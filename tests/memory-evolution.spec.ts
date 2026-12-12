import { describe, expect, it } from 'vitest'
import type { DocumentSnapshot } from 'dsh-mnemon-source-documents/contracts'
import type { RuntimeMemoryEntry, RuntimeMemorySnapshot } from 'dsh-mnemon-source-runtime/contracts'
import { adjudicateEvolution, coverage, distinctiveTokens, evolutionPrompt, hardFacts } from '../src/host/memory-evolution.ts'
import type { MnemonReconcileOperation } from '../src/host/protocol.ts'

const POLICY = { minCoverage: 0.85, maxOperationsPerRun: 8, maxEntriesPerRun: 20, allowRemove: true }

function snapshot(entries: RuntimeMemoryEntry[]): RuntimeMemorySnapshot {
  return {
    directory: 'D:/data',
    sourcePath: 'D:/data/runtime/memories.json',
    revision: 'rev-1',
    generatedAt: '2026-12-12T00:00:00.000Z',
    entries,
    targets: {
      memory: { target: 'memory', used: 0, limit: 10_240, entryCount: entries.filter(entry => entry.target === 'memory').length, markdownPath: '' },
      user: { target: 'user', used: 0, limit: 4_096, entryCount: entries.filter(entry => entry.target === 'user').length, markdownPath: '' },
    },
  }
}

function documents(): DocumentSnapshot {
  return {
    workspaceRoot: 'D:/ws',
    directory: 'D:/data/documents',
    indexPath: 'D:/data/documents/index.json',
    generatedAt: '2026-12-12T00:00:00.000Z',
    revision: 'doc-1',
    limitBytes: 10_485_760,
    activeBytes: 0,
    activeCount: 0,
    archivedCount: 0,
    total: 0,
    documents: [],
  }
}

function memory(content: string, extra: Partial<RuntimeMemoryEntry> = {}): RuntimeMemoryEntry {
  return {
    content,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    target: 'memory',
    importance: 'normal',
    ...extra,
  }
}

function evidence(entries: RuntimeMemoryEntry[]) {
  return { runtime: snapshot(entries), documents: documents() }
}

describe('memory evolution tokenization', () => {
  it('keeps numbers, identifiers and CJK bigrams', () => {
    const tokens = distinctiveTokens('端口 8080，文件 src/host/tools.ts，memory evolution')
    expect(tokens.has('8080')).toBe(true)
    expect(tokens.has('src/host/tools.ts')).toBe(true)
    expect(tokens.has('memory')).toBe(true)
    expect(tokens.has('演化')).toBe(false)
    expect(tokens.has('端口')).toBe(true)
  })

  it('separates hard facts from ordinary words', () => {
    const facts = hardFacts('version 1.2.3 at C:\\work\\a.txt and https://example.com/x')
    expect(facts.has('1.2.3')).toBe(true)
    expect(facts.has('c:\\work\\a.txt')).toBe(true)
    expect(facts.has('https://example.com/x')).toBe(true)
    expect(facts.has('version')).toBe(false)
  })

  it('measures coverage', () => {
    expect(coverage('alpha beta gamma', 'alpha beta')).toBeCloseTo(2 / 3)
    expect(coverage('alpha', 'alpha beta')).toBe(1)
  })

  it('includes reviewer guidance in the planner prompt', () => {
    const prompt = evolutionPrompt({ runtime: snapshot([memory('One.')]), documents: documents() }, 'Merge the two build entries.')
    expect(prompt).toContain('Merge the two build entries.')
    expect(prompt).toContain('not what is allowed')
  })
})

describe('memory evolution adjudication', () => {
  it('accepts a merge that keeps every fact', () => {
    const entries = [
      memory('Deploy with pnpm build and pnpm test on node 24.'),
      memory('Use pnpm build before deploying.'),
    ]
    const operations: MnemonReconcileOperation[] = [
      { kind: 'runtime-replace', target: 'memory', oldText: entries[0]!.content, content: 'Use pnpm build and pnpm test on node 24 before deploying.', reason: 'merge duplicate build instructions' },
      { kind: 'runtime-remove', target: 'memory', oldText: entries[1]!.content, reason: 'covered by the merged entry' },
    ]
    const decision = adjudicateEvolution(operations, evidence(entries), POLICY)
    expect(decision.accepted).toBe(true)
    if (!decision.accepted) return
    expect(decision.before).toHaveLength(2)
    expect(decision.inverse).toHaveLength(2)
    expect(decision.inverse[0]).toMatchObject({ kind: 'runtime-replace', content: entries[0]!.content })
    expect(decision.inverse[1]).toMatchObject({ kind: 'runtime-add', content: entries[1]!.content })
  })

  it('rejects a rewrite that drops a number', () => {
    const entries = [memory('The API listens on port 8080 and requires a token.')]
    const decision = adjudicateEvolution([
      { kind: 'runtime-replace', target: 'memory', oldText: entries[0]!.content, content: 'The API requires a token.', reason: 'shorten' },
    ], evidence(entries), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('hard facts')
  })

  it('never touches USER.md', () => {
    const entries = [memory('User prefers Chinese.', { target: 'user' })]
    const decision = adjudicateEvolution([
      { kind: 'runtime-replace', target: 'user', oldText: entries[0]!.content, content: 'User prefers English.', reason: 'rewrite' },
    ], evidence(entries), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('USER.md')
  })

  it('never touches pinned or branch-scoped entries', () => {
    const pinned = memory('Pinned fact.', { pinned: true })
    const scoped = memory('Branch-only fact.', { branches: ['feature'] })
    const decision = adjudicateEvolution([
      { kind: 'runtime-remove', target: 'memory', oldText: pinned.content, reason: 'drop' },
      { kind: 'runtime-remove', target: 'memory', oldText: scoped.content, reason: 'drop' },
    ], evidence([pinned, scoped]), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('pinned')
    expect(decision.reasons.join(' ')).toContain('branch-scoped')
  })

  it('never removes a critical entry', () => {
    const entries = [memory('Critical fact about tokens.', { importance: 'critical' }), memory('Other fact about tokens.')]
    const decision = adjudicateEvolution([
      { kind: 'runtime-remove', target: 'memory', oldText: entries[0]!.content, reason: 'covered' },
    ], evidence(entries), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('critical')
  })

  it('rejects lowering importance', () => {
    const entries = [memory('Critical rule about tokens.', { importance: 'critical' })]
    const decision = adjudicateEvolution([
      { kind: 'runtime-replace', target: 'memory', oldText: entries[0]!.content, content: 'Critical rule about tokens and scopes.', importance: 'low', reason: 'rewrite' },
    ], evidence(entries), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('importance')
  })

  it('rejects a removal whose facts no surviving entry covers', () => {
    const entries = [
      memory('The build uses pnpm.'),
      memory('The deploy host is 10.0.0.7 and the port is 9000.'),
    ]
    const decision = adjudicateEvolution([
      { kind: 'runtime-remove', target: 'memory', oldText: entries[1]!.content, reason: 'stale' },
    ], evidence(entries), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('surviving entry')
  })

  it('rejects duplicate leftovers', () => {
    const entries = [
      memory('The build uses pnpm and runs tests on node 24 always.'),
      memory('The build uses pnpm and runs tests on node 24 daily.'),
      memory('Unrelated notes.'),
    ]
    const decision = adjudicateEvolution([
      { kind: 'runtime-replace', target: 'memory', oldText: entries[0]!.content, content: entries[1]!.content, reason: 'rewrite into a duplicate' },
    ], evidence(entries), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('duplicate')
  })

  it('rejects plans above the operation cap', () => {
    const entries = Array.from({ length: 3 }, (_value, index) => memory(`Fact ${index} with 10${index} and extra detail.`))
    const decision = adjudicateEvolution(entries.map(entry => ({ kind: 'runtime-remove', target: 'memory', oldText: entry.content, reason: 'drop' }) as MnemonReconcileOperation),
      evidence(entries), { ...POLICY, maxOperationsPerRun: 2 })
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('maximum')
  })

  it('does not accept a growing batch', () => {
    const entries = [
      memory('Short one.'),
      memory('Short two.'),
    ]
    const decision = adjudicateEvolution([
      { kind: 'runtime-replace', target: 'memory', oldText: entries[0]!.content, content: 'Short one.'.padEnd(4000, 'x'), reason: 'expand' },
      { kind: 'runtime-remove', target: 'memory', oldText: entries[1]!.content, reason: 'drop' },
    ], evidence(entries), POLICY)
    expect(decision.accepted).toBe(false)
    if (decision.accepted) return
    expect(decision.reasons.join(' ')).toContain('grow')
  })
})
