import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { StorageRoot } from './config/index.ts'
import { writeAtomicJsonSync } from './fs-atomic.ts'
import type { MnemonReviewAutoDecision, MnemonReviewBeforeImage, MnemonReviewEntry, MnemonReviewLedgerView, MnemonReviewOpinion, MnemonReviewOrigin, MnemonReviewStatus } from './protocol.ts'

export const MNEMON_REVIEW_DIRECTORY = 'state'
export const MNEMON_REVIEW_FILE = 'review-ledger.json'
const MAX_REVIEW_ENTRIES = 200
const MAX_REVIEW_TEXT = 4_000
const LOCK_STALE_MS = 30_000
const STATUSES: ReadonlySet<string> = new Set<MnemonReviewStatus>(['pending', 'accepted', 'rejected'])

interface CachedLedger {
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
  entries: readonly MnemonReviewEntry[]
  byId: ReadonlyMap<string, MnemonReviewEntry>
  pendingCount: number
}

const EMPTY_SNAPSHOT: Omit<CachedLedger, 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'> = {
  entries: [],
  byId: new Map(),
  pendingCount: 0,
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown, limit = MAX_REVIEW_TEXT): string {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

function strings(value: unknown, limit = 64): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      result.push(item)
      if (result.length >= limit) break
    }
  }
  return result
}

function parseOpinions(value: unknown): MnemonReviewOpinion[] {
  if (!Array.isArray(value)) return []
  const opinions: MnemonReviewOpinion[] = []
  for (const raw of value) {
    const opinion = record(raw)
    if (opinion === undefined || typeof opinion.id !== 'string' || typeof opinion.text !== 'string') continue
    opinions.push({
      id: opinion.id,
      author: opinion.author === 'agent' ? 'agent' : 'user',
      text: text(opinion.text),
      createdAt: typeof opinion.createdAt === 'string' ? opinion.createdAt : new Date().toISOString(),
    })
  }
  return opinions
}

const IMPORTANCE: ReadonlySet<string> = new Set(['critical', 'normal', 'low'])

function parseAutoDecision(value: unknown): MnemonReviewAutoDecision | undefined {
  const auto = record(value)
  if (auto === undefined || auto.policy !== 'safe-v1') return undefined
  const applied = Number.isInteger(auto.applied) && (auto.applied as number) >= 0 ? auto.applied as number : 0
  const rejected = Number.isInteger(auto.rejected) && (auto.rejected as number) >= 0 ? auto.rejected as number : 0
  const reasons = strings(auto.reasons, 40)
  return { policy: 'safe-v1', applied, rejected, reasons }
}

function parseBeforeImages(value: unknown): MnemonReviewBeforeImage[] | undefined {
  if (!Array.isArray(value)) return undefined
  const images: MnemonReviewBeforeImage[] = []
  for (const raw of value) {
    const image = record(raw)
    if (image === undefined || image.target !== 'memory' || typeof image.content !== 'string') continue
    if (typeof image.importance !== 'string' || !IMPORTANCE.has(image.importance)) continue
    const branches = image.branches === undefined ? undefined : strings(image.branches, 100)
    images.push({ target: 'memory', content: image.content, importance: image.importance as MnemonReviewBeforeImage['importance'], ...(branches === undefined ? {} : { branches }) })
  }
  return images.length === value.length ? images : undefined
}

function parseOrigin(value: unknown): MnemonReviewOrigin | undefined {
  return value === 'sync' || value === 'evolution' ? value : undefined
}

function parseEntry(value: unknown): MnemonReviewEntry | undefined {
  const entry = record(value)
  if (entry === undefined || typeof entry.id !== 'string' || entry.id.trim() === '') return undefined
  if (typeof entry.status !== 'string' || !STATUSES.has(entry.status)) return undefined
  if (!Array.isArray(entry.operations)) return undefined
  const machine = record(entry.machine) ?? {}
  const createdAt = typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString()
  const auto = parseAutoDecision(entry.auto)
  const before = parseBeforeImages(entry.before)
  const inverse = Array.isArray(entry.inverse) ? entry.inverse as MnemonReviewEntry['inverse'] : undefined
  const origin = parseOrigin(entry.origin)
  return {
    id: entry.id,
    createdAt,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : createdAt,
    status: entry.status as MnemonReviewStatus,
    title: text(entry.title, 200),
    summary: text(entry.summary),
    machine: { id: text(machine.id, 120), label: text(machine.label, 200) },
    foreignMachines: strings(entry.foreignMachines, 32),
    operations: entry.operations as MnemonReviewEntry['operations'],
    opinions: parseOpinions(entry.opinions),
    ...(origin === undefined ? {} : { origin }),
    ...(auto === undefined ? {} : { auto }),
    ...(before === undefined ? {} : { before }),
    ...(inverse === undefined ? {} : { inverse }),
    ...(typeof entry.decidedAt === 'string' ? { decidedAt: entry.decidedAt } : {}),
    ...(typeof entry.appliedAt === 'string' ? { appliedAt: entry.appliedAt } : {}),
    ...(Array.isArray(entry.appliedOperations)
      ? { appliedOperations: entry.appliedOperations.filter((index): index is number => Number.isInteger(index) && index >= 0) }
      : {}),
    ...(typeof entry.failure === 'string' ? { failure: text(entry.failure) } : {}),
    ...(typeof entry.undoneAt === 'string' ? { undoneAt: entry.undoneAt } : {}),
    ...(typeof entry.undoFailure === 'string' ? { undoFailure: text(entry.undoFailure) } : {}),
  }
}

function indexEntries(entries: readonly MnemonReviewEntry[]): Pick<CachedLedger, 'entries' | 'byId' | 'pendingCount'> {
  const byId = new Map<string, MnemonReviewEntry>()
  let pendingCount = 0
  for (const entry of entries) {
    byId.set(entry.id, entry)
    if (entry.status === 'pending') pendingCount += 1
  }
  return { entries, byId, pendingCount }
}

export class MnemonReviewLedger {
  private readonly root: string
  private readonly directoryPath: string
  private readonly ledgerPath: string
  private readonly runner: Pick<StorageRoot, 'effectiveDataDir'> & Partial<Pick<StorageRoot, 'withExclusive'>>
  private queue: Promise<unknown> = Promise.resolve()
  private cached: CachedLedger | undefined

  constructor(runner: Pick<StorageRoot, 'effectiveDataDir'> & Partial<Pick<StorageRoot, 'withExclusive'>>) {
    this.runner = runner
    this.root = resolve(runner.effectiveDataDir())
    this.directoryPath = join(this.root, MNEMON_REVIEW_DIRECTORY)
    this.ledgerPath = join(this.directoryPath, MNEMON_REVIEW_FILE)
  }

  directory(): string {
    return this.directoryPath
  }

  path(): string {
    return this.ledgerPath
  }

  withExclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    const run = () => (this.runner.withExclusive !== undefined ? this.runner.withExclusive(operation) : Promise.resolve().then(operation))
    const next = this.queue.then(run)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  list(): MnemonReviewEntry[] {
    return structuredClone([...this.snapshot().entries])
  }

  view(): MnemonReviewLedgerView {
    const current = this.snapshot()
    const entries = structuredClone([...current.entries])
    const latest = entries[0]
    return {
      path: this.ledgerPath,
      entries,
      pending: current.pendingCount,
      ...(latest === undefined ? {} : { latest }),
    }
  }

  get(id: string): MnemonReviewEntry | undefined {
    return structuredClone(this.snapshot().byId.get(id))
  }

  create(input: {
    title: string
    summary: string
    machine: { id: string; label: string }
    foreignMachines: string[]
    operations: MnemonReviewEntry['operations']
    status?: Exclude<MnemonReviewStatus, 'pending'>
    origin?: MnemonReviewOrigin
    auto?: MnemonReviewAutoDecision
    before?: MnemonReviewBeforeImage[]
    inverse?: MnemonReviewEntry['inverse']
  }): MnemonReviewEntry {
    return this.withFileLock(() => {
      const at = new Date().toISOString()
      const status = input.status ?? 'pending'
      const entry: MnemonReviewEntry = {
        id: randomUUID(),
        createdAt: at,
        updatedAt: at,
        status,
        title: text(input.title, 200),
        summary: text(input.summary),
        machine: { id: text(input.machine.id, 120), label: text(input.machine.label, 200) },
        foreignMachines: strings(input.foreignMachines, 32),
        operations: structuredClone(input.operations),
        opinions: [],
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.auto === undefined ? {} : { auto: structuredClone(input.auto) }),
        ...(input.before === undefined ? {} : { before: structuredClone(input.before) }),
        ...(input.inverse === undefined ? {} : { inverse: structuredClone(input.inverse) }),
        ...(status === 'pending' ? {} : { decidedAt: at }),
      }
      this.save([entry, ...this.snapshot().entries])
      return structuredClone(entry)
    })
  }

  addOpinion(id: string, author: MnemonReviewOpinion['author'], value: string): MnemonReviewEntry {
    const opinion = text(value).trim()
    if (opinion === '') throw new Error('a review opinion must not be empty')
    return this.update(id, entry => ({
      ...entry,
      opinions: [...entry.opinions, { id: randomUUID(), author, text: opinion, createdAt: new Date().toISOString() }],
    }))
  }

  decide(id: string, status: Exclude<MnemonReviewStatus, 'pending'>): MnemonReviewEntry {
    return this.update(id, entry => {
      if (entry.status !== 'pending') throw new Error('this review was already decided: ' + entry.id)
      const { failure: _failure, ...rest } = entry
      return { ...rest, status, decidedAt: new Date().toISOString() }
    })
  }

  reopen(id: string): MnemonReviewEntry {
    return this.update(id, entry => {
      const { decidedAt: _decidedAt, appliedAt: _appliedAt, appliedOperations: _appliedOperations, failure: _failure, ...rest } = entry
      return { ...rest, status: 'pending' }
    })
  }

  applied(id: string, failure?: string, committed: readonly number[] = []): MnemonReviewEntry {
    return this.update(id, entry => {
      const { appliedAt: _appliedAt, failure: _failure, ...rest } = entry
      const done = [...new Set([...(entry.appliedOperations ?? []), ...committed])].sort((left, right) => left - right)
      return failure === undefined
        ? { ...rest, appliedAt: new Date().toISOString(), appliedOperations: done }
        : { ...rest, appliedOperations: done, failure }
    })
  }

  undone(id: string, failure?: string): MnemonReviewEntry {
    return this.update(id, entry => {
      const { undoneAt: _undoneAt, undoFailure: _undoFailure, ...rest } = entry
      return failure === undefined
        ? { ...rest, undoneAt: new Date().toISOString() }
        : { ...rest, undoFailure: text(failure) }
    })
  }

  private update(id: string, change: (entry: MnemonReviewEntry) => MnemonReviewEntry): MnemonReviewEntry {
    return this.withFileLock(() => {
      const current = this.snapshot()
      if (!current.byId.has(id)) throw new Error('unknown review entry: ' + id)
      const entries = [...current.entries]
      const index = entries.findIndex(entry => entry.id === id)
      if (index < 0) throw new Error('unknown review entry: ' + id)
      const next = { ...change(entries[index]!), updatedAt: new Date().toISOString() }
      entries[index] = next
      this.save(entries)
      return structuredClone(next)
    })
  }

  private withFileLock<T>(operation: () => T): T {
    mkdirSync(this.directoryPath, { recursive: true, mode: 0o700 })
    const lock = `${this.ledgerPath}.lock`
    let acquired = false
    for (let attempt = 0; attempt < 64; attempt += 1) {
      try {
        mkdirSync(lock, { mode: 0o700 })
        acquired = true
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmdirSync(lock)
        } catch {}
      }
    }
    if (!acquired) throw new Error('review ledger is busy: ' + this.ledgerPath)
    try {
      return operation()
    } finally {
      try { rmdirSync(lock) } catch {}
    }
  }

  private snapshot(): Pick<CachedLedger, 'entries' | 'byId' | 'pendingCount'> {
    let info
    try {
      info = statSync(this.ledgerPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cached = undefined
        return EMPTY_SNAPSHOT
      }
      throw error
    }
    const prev = this.cached
    if (prev !== undefined
      && prev.ino === info.ino
      && prev.size === info.size
      && prev.mtimeMs === info.mtimeMs
      && prev.ctimeMs === info.ctimeMs) {
      return prev
    }
    this.cached = undefined
    const parsed = JSON.parse(readFileSync(this.ledgerPath, 'utf8')) as unknown
    const file = record(parsed)
    if ((file?.version !== 1 && file?.version !== 2) || !Array.isArray(file.entries)) {
      throw new Error('review ledger is invalid: ' + this.ledgerPath)
    }
    const entries: MnemonReviewEntry[] = []
    for (const raw of file.entries) {
      const entry = parseEntry(raw)
      if (entry !== undefined) entries.push(entry)
    }
    const indexed = indexEntries(entries)
    this.cached = {
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      ...indexed,
    }
    return this.cached
  }

  private save(entries: MnemonReviewEntry[]): void {
    const kept = entries.length <= MAX_REVIEW_ENTRIES ? entries : [
      ...entries.filter(entry => entry.status === 'pending'),
      ...entries.filter(entry => entry.status !== 'pending'),
    ].slice(0, MAX_REVIEW_ENTRIES)
    writeAtomicJsonSync(this.ledgerPath, { version: 2, entries: kept })
    try {
      const info = statSync(this.ledgerPath)
      this.cached = {
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        ...indexEntries(kept),
      }
    } catch {
      this.cached = undefined
    }
  }
}
