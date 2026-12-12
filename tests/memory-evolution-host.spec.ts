import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentSnapshot } from 'dsh-mnemon-source-documents/contracts'
import type { RuntimeMemoryEntry, RuntimeMemorySnapshot } from 'dsh-mnemon-source-runtime/contracts'
import { resolveConfig } from '../src/host/config.ts'
import { MemoryEvolutionController } from '../src/host/memory-evolution-controller.ts'
import { MnemonReviewLedger } from '../src/host/review-ledger.ts'
import type { MnemonRuntimeGraph } from '../src/host/runtime.ts'
import { MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import { parent, subagents, toolRegistry } from './fixtures/subagent-coordinator.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mnemon-evolution-'))
  roots.push(root)
  return root
}

function memory(content: string, extra: Partial<RuntimeMemoryEntry> = {}): RuntimeMemoryEntry {
  return { content, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', target: 'memory', importance: 'normal', ...extra }
}

function snapshot(entries: RuntimeMemoryEntry[], revision = 'rev-1'): RuntimeMemorySnapshot {
  const view = (target: 'memory' | 'user') => ({ target, used: 0, limit: 10_240, entryCount: entries.filter(entry => entry.target === target).length, markdownPath: `/fixture/${target}.md` })
  return { directory: '/fixture/runtime', sourcePath: '/fixture/runtime/memories.json', revision, generatedAt: '2026-12-12T00:00:00.000Z', entries, targets: { memory: view('memory'), user: view('user') } }
}

function documents(): DocumentSnapshot {
  return {
    workspaceRoot: '/fixture', directory: '/fixture/documents', indexPath: '/fixture/documents/index.json',
    generatedAt: '2026-12-12T00:00:00.000Z', revision: 'doc-1', limitBytes: 10_485_760,
    activeBytes: 0, activeCount: 0, archivedCount: 0, total: 0, documents: [],
  }
}

function runtimeSession(entries: RuntimeMemoryEntry[], calls: unknown[]) {
  return {
    forGeneration() { return this },
    read: vi.fn(async (operation: string) => {
      if (operation === 'snapshot') return snapshot(entries)
      throw new Error('Unexpected Runtime read: ' + operation)
    }),
    mutate: vi.fn(async (operation: string, input: Record<string, unknown>) => {
      expect(operation).toBe('mutate')
      calls.push(input)
      if (input.action === 'replace') {
        const index = entries.findIndex(entry => entry.content === input.oldText)
        if (index < 0) throw new Error('replace target is gone')
        entries[index] = { ...entries[index]!, content: String(input.content) }
      } else if (input.action === 'remove') {
        const index = entries.findIndex(entry => entry.content === input.oldText)
        if (index < 0) throw new Error('remove target is gone')
        entries.splice(index, 1)
      } else if (input.action === 'add') {
        entries.push(memory(String(input.content), { importance: input.importance as RuntimeMemoryEntry['importance'] }))
      }
      return { success: true, target: 'memory', entryCount: entries.length, usage: { used: 1, limit: 10_240 }, revision: 'rev-' + (calls.length + 1) }
    }),
  }
}

function fixture(options: { autoApply?: boolean; confirmWrites?: boolean; plan: unknown; entries: RuntimeMemoryEntry[] }) {
  const root = temporary()
  const calls: unknown[] = []
  const config = resolveConfig({
    writeEnabled: true,
    lifecycleEnabled: true,
    confirmWrites: options.confirmWrites ?? false,
    memoryEvolution: { enabled: true, autoApply: options.autoApply ?? true, minIntervalMs: 60_000 },
  })
  const runtime = runtimeSession(options.entries, calls)
  const documentSession = { forGeneration() { return this }, read: vi.fn(async () => documents()), mutate: vi.fn(async () => ({})) }
  const generation = {
    strategy: { definition: { manifest: { typeId: 'default-three-tier', workflows: ['memory-evolution'] } } },
    sourceInstances: () => [
      { sourceInstanceKey: 'source:mnemon-source-runtime', sourceTypeId: 'runtime' },
      { sourceInstanceKey: 'source:mnemon-source-documents', sourceTypeId: 'documents' },
    ],
  }
  const ledger = new MnemonReviewLedger({ effectiveDataDir: () => root, withExclusive: async <T,>(operation: () => T | Promise<T>) => operation() })
  const graph = {
    config,
    directory: root,
    packs: { identity: () => ({ id: 'machine-a', label: 'laptop', createdAt: 'now' }) },
    reviews: ledger,
    memoryComposition: { acquire: () => ({ generation, release: () => {} }) },
    source: (type: string) => type === 'runtime' ? runtime : documentSession,
  } as unknown as MnemonRuntimeGraph
  const host = subagents(options.plan)
  const registry = toolRegistry()
  const source = { config, forAgent: () => graph, executions: {}, onChanged: () => () => {}, memoryParticipation: () => ({ excluded: false }) }
  const coordinator = new MnemonSubagentCoordinator(host.value, source as never, registry.value, undefined, undefined,
    async (_scope, _signal, operation) => operation(parent()))
  return { root, config, graph, runtime, documentSession, ledger, host, coordinator, calls, entries: options.entries }
}

const MERGE_PLAN = (entries: RuntimeMemoryEntry[]) => ({
  title: 'Merge duplicate build rules',
  summary: 'Two entries describe the same build command.',
  action: 'planned',
  operations: [
    { kind: 'runtime-replace', target: 'memory', oldText: entries[0]!.content, content: 'Use pnpm build and pnpm test on node 24 before deploy.', reason: 'merge the duplicate build instructions' },
    { kind: 'runtime-remove', target: 'memory', oldText: entries[1]!.content, reason: 'covered by the merged entry' },
  ],
})

describe('memory evolution host flow', () => {
  it('applies a safe plan through the Runtime Source and records before/inverse', async () => {
    const entries = [memory('Use pnpm build on node 24 before deploy.'), memory('Use pnpm test on node 24 before deploy.')]
    const original = entries.map(entry => entry.content)
    const f = fixture({ plan: MERGE_PLAN(entries), entries })
    const result = await f.coordinator.evolve(f.graph, { storage: 'global' }, new AbortController().signal)
    expect(result.action).toBe('applied')
    expect(result.applied).toBe(2)
    expect(f.calls).toEqual([
      { action: 'replace', target: 'memory', oldText: original[0], content: 'Use pnpm build and pnpm test on node 24 before deploy.' },
      { action: 'remove', target: 'memory', oldText: original[1] },
    ])
    const entry = f.ledger.view().entries[0]!
    expect(entry).toMatchObject({ origin: 'evolution', status: 'accepted' })
    expect(entry.auto).toMatchObject({ policy: 'safe-v1', rejected: 0 })
    expect(entry.before).toHaveLength(2)
    expect(entry.inverse).toHaveLength(2)
    expect(entry.appliedOperations).toEqual([0, 1])
  })

  it('leaves an unsafe plan pending and writes nothing', async () => {
    const entries = [memory('The API uses port 8080.'), memory('The API uses a token.')]
    const plan = {
      title: 'Shorten memory', summary: 'One entry is long.', action: 'planned',
      operations: [{ kind: 'runtime-replace', target: 'memory', oldText: entries[0]!.content, content: 'The API is configured.', reason: 'shorten' }],
    }
    const f = fixture({ plan, entries })
    const result = await f.coordinator.evolve(f.graph, { storage: 'global' }, new AbortController().signal)
    expect(result.action).toBe('pending')
    expect(result.rejected).toBe(1)
    expect(f.calls).toEqual([])
    const entry = f.ledger.view().entries[0]!
    expect(entry.status).toBe('pending')
    expect(entry.auto?.reasons.join(' ')).toContain('hard facts')
  })

  it('never applies USER.md or pinned entries', async () => {
    const entries = [memory('User prefers Chinese.', { target: 'user' }), memory('Pinned rule.', { pinned: true }), memory('An ordinary rule.')]
    const plan = {
      title: 'Rewrite', summary: 'Rewrite a preference.', action: 'planned',
      operations: [
        { kind: 'runtime-replace', target: 'user', oldText: entries[0]!.content, content: 'User prefers English.', reason: 'rewrite' },
        { kind: 'runtime-remove', target: 'memory', oldText: entries[1]!.content, reason: 'drop' },
      ],
    }
    const f = fixture({ plan, entries })
    const result = await f.coordinator.evolve(f.graph, { storage: 'global' }, new AbortController().signal)
    expect(result.action).toBe('pending')
    expect(f.calls).toEqual([])
    expect(result.reasons.join(' ')).toContain('USER.md')
    expect(result.reasons.join(' ')).toContain('pinned')
  })

  it('proposes only when autoApply is off', async () => {
    const entries = [memory('Use pnpm build on node 24 before deploy.'), memory('Use pnpm test on node 24 before deploy.')]
    const f = fixture({ plan: MERGE_PLAN(entries), entries, autoApply: false })
    const result = await f.coordinator.evolve(f.graph, { storage: 'global' }, new AbortController().signal)
    expect(result.action).toBe('planned')
    expect(f.calls).toEqual([])
    expect(f.ledger.view().entries[0]!.status).toBe('pending')
  })

  it('undoes an applied evolution entry', async () => {
    const entries = [memory('Use pnpm build on node 24 before deploy.'), memory('Use pnpm test on node 24 before deploy.')]
    const original = entries.map(entry => entry.content)
    const f = fixture({ plan: MERGE_PLAN(entries), entries })
    const applied = await f.coordinator.evolve(f.graph, { storage: 'global' }, new AbortController().signal)
    expect(applied.entry?.id).toBeDefined()
    const controller = new MemoryEvolutionController(
      { forAgent: () => f.graph, memoryParticipation: () => ({ excluded: false }) },
      { evolve: (graph, scope, signal, options) => f.coordinator.evolve(graph, scope, signal, options) },
    )
    const undone = await controller.undo(f.graph, { storage: 'global' }, applied.entry!.id, new AbortController().signal)
    expect(undone?.undoneAt).toBeDefined()
    expect(f.calls.at(-1)).toEqual({ action: 'replace', target: 'memory', oldText: 'Use pnpm build and pnpm test on node 24 before deploy.', content: original[0], importance: 'normal' })
    expect(f.calls.at(-2)).toEqual({ action: 'add', target: 'memory', content: original[1], importance: 'normal' })
    expect(f.entries.map(entry => entry.content).sort()).toEqual([...original].sort())
  })

  it('debounces notifications and respects the minimum interval', async () => {
    vi.useFakeTimers()
    try {
      const entries = [memory('One.'), memory('Two.')]
      const f = fixture({ plan: MERGE_PLAN(entries), entries })
      f.config.memoryEvolution.minIntervalMs = 600_000
      const runner = vi.fn(async () => ({ action: 'none' as const, applied: 0, rejected: 0, reasons: [] }))
      const controller = new MemoryEvolutionController(
        { forAgent: () => f.graph, memoryParticipation: () => ({ excluded: false }) },
        { evolve: runner },
      )
      const agent = parent()
      controller.notify(agent)
      controller.notify(agent)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runner).toHaveBeenCalledTimes(1)
      controller.notify(agent)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runner).toHaveBeenCalledTimes(1)
      controller.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does nothing when the feature is disabled', async () => {
    const entries = [memory('One.'), memory('Two.')]
    const f = fixture({ plan: MERGE_PLAN(entries), entries })
    f.config.memoryEvolution.enabled = false
    const runner = vi.fn(async () => ({ action: 'none' as const, applied: 0, rejected: 0, reasons: [] }))
    const controller = new MemoryEvolutionController(
      { forAgent: () => f.graph, memoryParticipation: () => ({ excluded: false }) },
      { evolve: runner },
    )
    controller.notify(parent())
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(runner).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('blocks automatic runs while write confirmation is on', async () => {
    const entries = [memory('Use pnpm build on node 24 before deploy.'), memory('Use pnpm test on node 24 before deploy.')]
    const f = fixture({ plan: MERGE_PLAN(entries), entries, confirmWrites: true })
    const controller = new MemoryEvolutionController(
      { forAgent: () => f.graph, memoryParticipation: () => ({ excluded: false }) },
      { evolve: (graph, scope, signal, options) => f.coordinator.evolve(graph, scope, signal, options) },
    )
    const result = await controller.run(f.graph, { storage: 'global' }, 'automatic', new AbortController().signal)
    expect(result.action).toBe('failed')
    expect(result.reasons.join(' ')).toContain('write confirmation')
    expect(f.calls).toEqual([])
  })
})
