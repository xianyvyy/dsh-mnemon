import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HostAgent } from './dsh.ts'
import type { MemoryOperationScope } from '../core/contracts/index.ts'
import type { MnemonEvolutionLastRun, MnemonEvolutionOptions, MnemonEvolutionResult, MnemonEvolutionStatus } from './protocol.ts'
import type { MnemonAgentRuntimeSource, MnemonRuntimeGraph } from './runtime.ts'
import { agentScope } from './runtime.ts'
import { allowsParticipation } from './access.ts'
import { strategyDrives } from './strategy-workflows.ts'
import { writeAtomicJsonSync } from './fs-atomic.ts'
import { applyReconcileOperations, sourceApplier, type MnemonReconcileSessions } from './reconcile.ts'

export interface MemoryEvolutionRunner {
  evolve(graph: MnemonRuntimeGraph, scope: MemoryOperationScope, signal: AbortSignal, options?: MnemonEvolutionOptions): Promise<MnemonEvolutionResult>
}

interface EvolutionState {
  lastRunAt: number | null
  day: string
  runsToday: number
  lastResult?: MnemonEvolutionLastRun
}

const STATE_VERSION = 1
const EMPTY_STATE: EvolutionState = { lastRunAt: null, day: '', runsToday: 0 }

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function statePath(graph: MnemonRuntimeGraph): string {
  return join(graph.directory, 'state', 'evolution', 'state.json')
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function readState(graph: MnemonRuntimeGraph): EvolutionState {
  try {
    const parsed = record(JSON.parse(readFileSync(statePath(graph), 'utf8')))
    if (parsed === undefined || parsed.version !== STATE_VERSION) return { ...EMPTY_STATE }
    const lastRunAt = Number.isSafeInteger(parsed.lastRunAt) && (parsed.lastRunAt as number) >= 0 ? parsed.lastRunAt as number : null
    const day = typeof parsed.day === 'string' ? parsed.day : ''
    const runsToday = Number.isSafeInteger(parsed.runsToday) && (parsed.runsToday as number) >= 0 ? parsed.runsToday as number : 0
    const lastResult = record(parsed.lastResult) as unknown as MnemonEvolutionLastRun | undefined
    return { lastRunAt, day, runsToday, ...(lastResult === undefined ? {} : { lastResult }) }
  } catch {
    return { ...EMPTY_STATE }
  }
}

function writeState(graph: MnemonRuntimeGraph, state: EvolutionState): void {
  const path = statePath(graph)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeAtomicJsonSync(path, { version: STATE_VERSION, ...state })
}

function failure(reason: string): MnemonEvolutionResult {
  return { action: 'failed', applied: 0, rejected: 0, reasons: [reason] }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class MemoryEvolutionController {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly controllers = new Set<AbortController>()
  private running = false
  private disposed = false

  constructor(
    private readonly runtime: Pick<MnemonAgentRuntimeSource, 'forAgent' | 'memoryParticipation'>,
    private readonly runner: MemoryEvolutionRunner,
  ) {}

  notify(agent: HostAgent): void {
    if (this.disposed) return
    let graph: MnemonRuntimeGraph
    try { graph = this.runtime.forAgent(agent) } catch { return }
    const config = graph.config.memoryEvolution
    if (!config.enabled || this.blocked(graph, 'automatic') !== undefined) return
    try { if (this.runtime.memoryParticipation?.(agent).excluded === true) return } catch { return }
    const scope = agentScope(agent, graph.config)
    const key = graph.directory
    const previous = this.timers.get(key)
    if (previous !== undefined) clearTimeout(previous)
    const timer = setTimeout(() => {
      this.timers.delete(key)
      const controller = new AbortController()
      this.controllers.add(controller)
      void this.run(graph, scope, 'automatic', controller.signal)
        .catch(() => undefined)
        .finally(() => { this.controllers.delete(controller) })
    }, config.debounceMs)
    ;(timer as { unref?(): void }).unref?.()
    this.timers.set(key, timer)
  }

  status(graph: MnemonRuntimeGraph): MnemonEvolutionStatus {
    const config = graph.config.memoryEvolution
    const now = Date.now()
    const state = readState(graph)
    const runsToday = state.day === dayKey(now) ? state.runsToday : 0
    const blocked = this.blocked(graph, 'automatic')
    return {
      enabled: config.enabled,
      autoApply: config.autoApply,
      running: this.running,
      runsToday,
      maxRunsPerDay: config.maxRunsPerDay,
      ...(state.lastRunAt === null ? {} : { lastRunAt: new Date(state.lastRunAt).toISOString() }),
      ...(state.lastRunAt === null ? {} : { nextRunAt: new Date(state.lastRunAt + config.minIntervalMs).toISOString() }),
      ...(state.lastResult === undefined ? {} : { lastResult: state.lastResult }),
      ...(blocked === undefined ? {} : { blocked }),
    }
  }

  async run(graph: MnemonRuntimeGraph, scope: MemoryOperationScope, trigger: 'automatic' | 'manual', signal: AbortSignal, options: MnemonEvolutionOptions = {}): Promise<MnemonEvolutionResult> {
    if (this.disposed) return failure('memory evolution is disposed')
    const config = graph.config.memoryEvolution
    const blocked = this.blocked(graph, trigger)
    if (blocked !== undefined) return failure(blocked)
    if (this.running) return failure('memory evolution is already running')
    const now = Date.now()
    const state = readState(graph)
    if (trigger === 'automatic') {
      if (state.lastRunAt !== null && now - state.lastRunAt < config.minIntervalMs) return failure('memory evolution is cooling down')
      if (config.maxRunsPerDay > 0 && state.day === dayKey(now) && state.runsToday >= config.maxRunsPerDay) return failure('memory evolution reached its daily limit')
    }
    this.running = true
    const reserved: EvolutionState = {
      ...state,
      lastRunAt: now,
      day: dayKey(now),
      runsToday: (state.day === dayKey(now) ? state.runsToday : 0) + 1,
    }
    try {
      writeState(graph, reserved)
    } catch (error) {
      this.running = false
      return failure('memory evolution state is unavailable: ' + message(error))
    }
    try {
      const result = await this.runner.evolve(graph, scope, signal, { ...options, trigger })
      this.finish(graph, reserved, result)
      return result
    } catch (error) {
      this.finish(graph, reserved, failure(message(error)))
      return failure(message(error))
    } finally {
      this.running = false
    }
  }

  async undo(graph: MnemonRuntimeGraph, scope: MemoryOperationScope, id: string, signal: AbortSignal): Promise<ReturnType<MnemonRuntimeGraph['reviews']['get']>> {
    if (graph.config.confirmWrites) throw new Error('memory evolution undo is unavailable while write confirmation is enabled')
    const entry = graph.reviews.get(id)
    if (entry === undefined) throw new Error('unknown review entry: ' + id)
    if (entry.origin !== 'evolution') throw new Error('only automatic memory evolution entries can be undone')
    if (entry.undoneAt !== undefined) throw new Error('this memory evolution entry was already undone')
    const applied = entry.appliedOperations ?? []
    if (applied.length === 0) throw new Error('this memory evolution entry has no applied operations to undo')
    const inverse = entry.inverse
    if (inverse === undefined || inverse.length !== entry.operations.length) throw new Error('this memory evolution entry has no undo record')
    const operations = applied
      .map(index => inverse[index])
      .filter((operation): operation is NonNullable<typeof operation> => operation !== undefined)
      .reverse()
    if (operations.length === 0) throw new Error('this memory evolution entry has no applicable undo operations')
    const runtimeSource = graph.source('runtime', scope)
    const documentsSource = (() => {
      try { return graph.source('documents', scope) } catch {
        return { read: async () => { throw new Error('Documents is not installed') }, mutate: async () => { throw new Error('Documents is not installed') } }
      }
    })()
    const sessions: MnemonReconcileSessions = {
      runtime: runtimeSource,
      documents: documentsSource,
    }
    const snapshot = await runtimeSource.read<{ entries?: Array<{ target: string; content: string }> }>('snapshot', null, signal)
    const memory = (snapshot.entries ?? []).filter((item: { target: string; content: string }) => item.target === 'memory')
    for (const operation of operations) {
      if (operation.kind !== 'runtime-replace' || operation.target !== 'memory') continue
      const matches = memory.filter((item: { target: string; content: string }) => item.content === operation.oldText || item.content.includes(operation.oldText))
      if (matches.length !== 1) throw new Error('the memory changed since this evolution ran; undo would be ambiguous')
    }
    const outcome = await applyReconcileOperations(operations, sourceApplier(sessions), signal)
    const failureText = outcome.failures.length === 0 ? undefined : outcome.failures.join('; ')
    const updated = graph.reviews.undone(id, failureText)
    if (failureText !== undefined) throw new Error(failureText)
    return updated
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const controller of this.controllers) controller.abort(new Error('memory evolution is disposed'))
    this.controllers.clear()
  }

  private blocked(graph: MnemonRuntimeGraph, trigger: 'automatic' | 'manual'): string | undefined {
    if (this.disposed) return 'memory evolution is disposed'
    const config = graph.config.memoryEvolution
    if (!config.enabled) return 'memory evolution is disabled'
    if (!graph.config.lifecycleEnabled) return 'the lifecycle is disabled'
    if (!graph.config.writeEnabled) return 'dsh-mnemon is configured read-only'
    if (graph.config.confirmWrites) return 'write confirmation is enabled'
    if (!allowsParticipation(graph.config, 'runtime', 'write', trigger === 'automatic' ? 'automatic' : 'manual')) return 'Runtime memory writes are off for this trigger'
    let drives = false
    try {
      const lease = graph.memoryComposition.acquire()
      try {
        const manifest = lease.generation.strategy?.definition.manifest
        drives = manifest !== undefined && strategyDrives(manifest, 'memory-evolution')
      } finally { lease.release() }
    } catch { drives = false }
    return drives ? undefined : 'the current Strategy does not declare memory-evolution'
  }

  private finish(graph: MnemonRuntimeGraph, state: EvolutionState, result: MnemonEvolutionResult): void {
    const lastResult: MnemonEvolutionLastRun = {
      at: new Date().toISOString(),
      action: result.action,
      applied: result.applied,
      rejected: result.rejected,
      ...(result.reasons.length === 0 ? {} : { reasons: result.reasons.slice(0, 20) }),
      ...(result.entry === undefined ? {} : { entryId: result.entry.id }),
    }
    try { writeState(graph, { ...state, lastResult }) } catch { /* status is best effort */ }
  }
}
