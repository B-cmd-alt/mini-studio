import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { StudioError } from '../util/errors.ts'
import { newId } from '../util/ids.ts'
import type {
  Asset,
  Character,
  Creation,
  CreationStatus,
  EventType,
  GenerationParams,
  Id,
  LedgerEntry,
  LedgerType,
  Location,
  MediaKind,
  MemoryItem,
  MemoryScope,
  Project,
  Run,
  RunStatus,
  Script,
  Shot,
  TraceEvent,
} from './types.ts'

// All SQL lives in this file. The rest of the code works with the domain types
// and never sees a row. Calls are synchronous (node:sqlite), which keeps
// transactions simple: nothing else can run in the middle of one.

type Row = Record<string, unknown>
type Value = string | number | null
type Patch = Record<string, Value | boolean | undefined>

const now = (): string => new Date().toISOString()

function column(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
}

function sqlValue(value: Value | boolean): Value {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value
}

const str = (row: Row, key: string): string => row[key] as string
const num = (row: Row, key: string): number => row[key] as number
const strOrNull = (row: Row, key: string): string | null => (row[key] as string | null) ?? null
const numOrNull = (row: Row, key: string): number | null => (row[key] as number | null) ?? null
const json = (text: unknown): unknown => (typeof text === 'string' ? JSON.parse(text) : null)

export class Store {
  readonly db: DatabaseSync
  private depth = 0

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
  }

  close(): void {
    this.db.close()
  }

  /** Runs `fn` in one transaction. Nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.depth++
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    } finally {
      this.depth--
    }
  }

  private all(sql: string, ...params: Value[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[]
  }

  private one(sql: string, ...params: Value[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined
  }

  private run(sql: string, ...params: Value[]): number {
    return Number(this.db.prepare(sql).run(...params).changes)
  }

  private insert(table: string, values: Patch): void {
    const entries = Object.entries(values).filter(([, v]) => v !== undefined) as [string, Value | boolean][]
    const columns = entries.map(([k]) => column(k)).join(', ')
    const marks = entries.map(() => '?').join(', ')
    this.run(`INSERT INTO ${table} (${columns}) VALUES (${marks})`, ...entries.map(([, v]) => sqlValue(v)))
  }

  private update(table: string, id: Id, patch: Patch): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined) as [string, Value | boolean][]
    if (entries.length === 0) return
    const sets = entries.map(([k]) => `${column(k)} = ?`).join(', ')
    const changed = this.run(`UPDATE ${table} SET ${sets} WHERE id = ?`, ...entries.map(([, v]) => sqlValue(v)), id)
    if (changed === 0) throw new StudioError('not_found', `No ${table} with id ${id}`)
  }

  // ---- assets -------------------------------------------------------------

  insertAsset(asset: Asset): void {
    this.insert('asset', { ...asset })
  }

  getAsset(id: Id): Asset {
    const row = this.one('SELECT * FROM asset WHERE id = ?', id)
    if (!row) throw new StudioError('not_found', `No asset with id ${id}`)
    return toAsset(row)
  }

  findAssetBySha(sha256: string): Asset | null {
    const row = this.one('SELECT * FROM asset WHERE sha256 = ?', sha256)
    return row ? toAsset(row) : null
  }

  listAssets(filter: { kind?: MediaKind; source?: Asset['source']; limit?: number } = {}): Asset[] {
    return this.all(
      `SELECT * FROM asset WHERE (?1 IS NULL OR kind = ?1) AND (?2 IS NULL OR source = ?2)
       ORDER BY created_at DESC LIMIT ?3`,
      filter.kind ?? null,
      filter.source ?? null,
      filter.limit ?? 50,
    ).map(toAsset)
  }

  // ---- creations ----------------------------------------------------------

  insertCreation(creation: Creation): void {
    const { params, ...rest } = creation
    this.insert('creation', { ...rest, kind: params.kind, paramsJson: JSON.stringify(params) })
  }

  getCreation(id: Id): Creation {
    const row = this.one('SELECT * FROM creation WHERE id = ?', id)
    if (!row) throw new StudioError('not_found', `No creation with id ${id}`)
    return toCreation(row)
  }

  findCreationByKey(idempotencyKey: string): Creation | null {
    const row = this.one('SELECT * FROM creation WHERE idempotency_key = ?', idempotencyKey)
    return row ? toCreation(row) : null
  }

  updateCreation(
    id: Id,
    patch: Partial<
      Pick<Creation, 'status' | 'vendorJobId' | 'attempts' | 'costUsd' | 'assetId' | 'error' | 'idempotencyKey'>
    >,
  ): Creation {
    this.update('creation', id, { ...patch, updatedAt: now() })
    return this.getCreation(id)
  }

  listCreations(
    filter: { kind?: MediaKind; status?: CreationStatus; projectId?: Id; limit?: number } = {},
  ): Creation[] {
    return this.all(
      `SELECT * FROM creation
       WHERE (?1 IS NULL OR kind = ?1) AND (?2 IS NULL OR status = ?2) AND (?3 IS NULL OR project_id = ?3)
       ORDER BY created_at DESC, rowid DESC LIMIT ?4`,
      filter.kind ?? null,
      filter.status ?? null,
      filter.projectId ?? null,
      filter.limit ?? 50,
    ).map(toCreation)
  }

  /** Creations that have not reached a final status. These are what `recover` picks up. */
  listOpenCreations(): Creation[] {
    return this.all(`SELECT * FROM creation WHERE status IN ('queued', 'running') ORDER BY created_at`).map(toCreation)
  }

  // ---- credits ------------------------------------------------------------

  /** Returns false when the unique indexes say this entry already exists. */
  addLedger(entry: { creationId: Id | null; type: LedgerType; amount: number; note?: string }): boolean {
    const changed = this.run(
      'INSERT OR IGNORE INTO credit_ledger (creation_id, type, amount, note, created_at) VALUES (?, ?, ?, ?, ?)',
      entry.creationId,
      entry.type,
      entry.amount,
      entry.note ?? null,
      now(),
    )
    return changed > 0
  }

  balance(): number {
    return num(this.one('SELECT COALESCE(SUM(amount), 0) AS total FROM credit_ledger') as Row, 'total')
  }

  ledgerFor(creationId: Id): LedgerEntry[] {
    return this.all('SELECT * FROM credit_ledger WHERE creation_id = ? ORDER BY id', creationId).map(toLedger)
  }

  listLedger(limit = 50): LedgerEntry[] {
    return this.all('SELECT * FROM credit_ledger ORDER BY id DESC LIMIT ?', limit).map(toLedger)
  }

  /** Credits a project has used or is holding: the negated sum of its ledger rows. */
  projectSpend(projectId: Id): number {
    const row = this.one(
      `SELECT COALESCE(-SUM(l.amount), 0) AS spent FROM credit_ledger l
       JOIN creation c ON c.id = l.creation_id WHERE c.project_id = ?`,
      projectId,
    ) as Row
    return num(row, 'spent')
  }

  // ---- projects -----------------------------------------------------------

  insertProject(project: Project): void {
    this.insert('project', { ...project })
  }

  getProject(id: Id): Project {
    const row = this.one('SELECT * FROM project WHERE id = ?', id)
    if (!row) throw new StudioError('not_found', `No project with id ${id}`)
    return toProject(row)
  }

  listProjects(limit = 50): Project[] {
    return this.all('SELECT * FROM project ORDER BY created_at DESC, rowid DESC LIMIT ?', limit).map(toProject)
  }

  updateProject(
    id: Id,
    patch: Partial<Omit<Project, 'id' | 'createdAt' | 'updatedAt'>>,
  ): Project {
    this.update('project', id, { ...patch, updatedAt: now() })
    return this.getProject(id)
  }

  addScript(projectId: Id, text: string): Script {
    const row = this.one('SELECT COALESCE(MAX(version), 0) AS v FROM script WHERE project_id = ?', projectId) as Row
    const script: Script = { id: newId('scr'), projectId, version: num(row, 'v') + 1, text, createdAt: now() }
    this.insert('script', { ...script })
    return script
  }

  latestScript(projectId: Id): Script | null {
    const row = this.one('SELECT * FROM script WHERE project_id = ? ORDER BY version DESC LIMIT 1', projectId)
    return row
      ? {
          id: str(row, 'id'),
          projectId: str(row, 'project_id'),
          version: num(row, 'version'),
          text: str(row, 'text'),
          createdAt: str(row, 'created_at'),
        }
      : null
  }

  // ---- cast and locations -------------------------------------------------

  insertCharacter(character: Character): void {
    this.insert('character', { ...character })
  }

  listCharacters(projectId: Id): Character[] {
    return this.all('SELECT * FROM character WHERE project_id = ? ORDER BY rowid', projectId).map(toCharacter)
  }

  updateCharacter(id: Id, patch: Partial<Pick<Character, 'name' | 'description' | 'refAssetId' | 'refHash'>>): void {
    this.update('character', id, patch)
  }

  insertLocation(location: Location): void {
    this.insert('location', { ...location })
  }

  listLocations(projectId: Id): Location[] {
    return this.all('SELECT * FROM location WHERE project_id = ? ORDER BY rowid', projectId).map(toLocation)
  }

  updateLocation(id: Id, patch: Partial<Pick<Location, 'name' | 'description' | 'refAssetId' | 'refHash'>>): void {
    this.update('location', id, patch)
  }

  // ---- shots --------------------------------------------------------------

  insertShot(shot: Shot): void {
    const { characterIds, ...rest } = shot
    this.tx(() => {
      this.insert('shot', { ...rest })
      this.setShotCharacters(shot.id, characterIds)
    })
  }

  listShots(projectId: Id): Shot[] {
    const cast = new Map<Id, Id[]>()
    for (const row of this.all(
      `SELECT sc.shot_id, sc.character_id FROM shot_character sc
       JOIN shot s ON s.id = sc.shot_id WHERE s.project_id = ? ORDER BY sc.rowid`,
      projectId,
    )) {
      const list = cast.get(str(row, 'shot_id')) ?? []
      list.push(str(row, 'character_id'))
      cast.set(str(row, 'shot_id'), list)
    }
    return this.all('SELECT * FROM shot WHERE project_id = ? ORDER BY idx', projectId).map((row) =>
      toShot(row, cast.get(str(row, 'id')) ?? []),
    )
  }

  updateShot(
    id: Id,
    patch: Partial<Omit<Shot, 'id' | 'projectId' | 'characterIds'>> & { characterIds?: Id[] },
  ): void {
    const { characterIds, ...rest } = patch
    this.tx(() => {
      this.update('shot', id, rest)
      if (characterIds) this.setShotCharacters(id, characterIds)
    })
  }

  /** Removes a shot and closes the gap in the numbering. */
  deleteShot(id: Id): void {
    this.tx(() => {
      const row = this.one('SELECT project_id, idx FROM shot WHERE id = ?', id)
      if (!row) throw new StudioError('not_found', `No shot with id ${id}`)
      this.run('DELETE FROM shot WHERE id = ?', id)
      this.run('UPDATE shot SET idx = idx - 1 WHERE project_id = ? AND idx > ?', str(row, 'project_id'), num(row, 'idx'))
    })
  }

  /** Opens a slot at `idx` by moving later shots down one. */
  shiftShotsFrom(projectId: Id, idx: number): void {
    this.run('UPDATE shot SET idx = idx + 1 WHERE project_id = ? AND idx >= ?', projectId, idx)
  }

  private setShotCharacters(shotId: Id, characterIds: readonly Id[]): void {
    this.run('DELETE FROM shot_character WHERE shot_id = ?', shotId)
    for (const characterId of characterIds) {
      this.run('INSERT INTO shot_character (shot_id, character_id) VALUES (?, ?)', shotId, characterId)
    }
  }

  // ---- memory -------------------------------------------------------------

  setMemory(scope: MemoryScope, scopeId: string, key: string, value: string): void {
    this.run(
      `INSERT INTO memory (scope, scope_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (scope, scope_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      scope,
      scopeId,
      key,
      value,
      now(),
    )
  }

  deleteMemory(scope: MemoryScope, scopeId: string, key: string): boolean {
    return this.run('DELETE FROM memory WHERE scope = ? AND scope_id = ? AND key = ?', scope, scopeId, key) > 0
  }

  listMemory(scope: MemoryScope, scopeId: string): MemoryItem[] {
    return this.all('SELECT * FROM memory WHERE scope = ? AND scope_id = ? ORDER BY key', scope, scopeId).map(
      (row) => ({
        scope: str(row, 'scope') as MemoryScope,
        scopeId: str(row, 'scope_id'),
        key: str(row, 'key'),
        value: str(row, 'value'),
        updatedAt: str(row, 'updated_at'),
      }),
    )
  }

  // ---- runs and trace events ----------------------------------------------

  insertRun(run: Run): void {
    this.insert('run', { ...run })
  }

  getRun(id: Id): Run {
    const row = this.one('SELECT * FROM run WHERE id = ?', id)
    if (!row) throw new StudioError('not_found', `No run with id ${id}`)
    return toRun(row)
  }

  listRuns(filter: { projectId?: Id; limit?: number } = {}): Run[] {
    return this.all(
      'SELECT * FROM run WHERE (?1 IS NULL OR project_id = ?1) ORDER BY created_at DESC, rowid DESC LIMIT ?2',
      filter.projectId ?? null,
      filter.limit ?? 20,
    ).map(toRun)
  }

  updateRun(id: Id, patch: { status?: RunStatus; projectId?: Id | null }): void {
    this.update('run', id, { ...patch, updatedAt: now() })
  }

  /** The saved conversation of a chat run, so a later process can carry on from it. */
  getRunState(id: Id): unknown {
    const row = this.one('SELECT state_json FROM run WHERE id = ?', id)
    if (!row) throw new StudioError('not_found', `No run with id ${id}`)
    return json(row['state_json'])
  }

  setRunState(id: Id, state: unknown): void {
    this.update('run', id, { stateJson: JSON.stringify(state), updatedAt: now() })
  }

  insertEvent(event: TraceEvent): void {
    const { input, output, ...rest } = event
    this.insert('event', {
      ...rest,
      inputJson: input === undefined ? null : JSON.stringify(input),
      outputJson: output === undefined ? null : JSON.stringify(output),
    })
  }

  endEvent(
    id: Id,
    patch: { output?: unknown; error?: string | null; inputTokens?: number; outputTokens?: number; costUsd?: number },
  ): void {
    const { output, ...rest } = patch
    this.update('event', id, {
      ...rest,
      outputJson: output === undefined ? undefined : JSON.stringify(output),
      endedAt: now(),
    })
  }

  listEvents(runId: Id): TraceEvent[] {
    return this.all('SELECT * FROM event WHERE run_id = ? ORDER BY started_at, rowid', runId).map(toEvent)
  }
}

// ---- row mappers ------------------------------------------------------------

function toAsset(row: Row): Asset {
  return {
    id: str(row, 'id'),
    kind: str(row, 'kind') as MediaKind,
    mime: str(row, 'mime'),
    path: str(row, 'path'),
    sha256: str(row, 'sha256'),
    bytes: num(row, 'bytes'),
    source: str(row, 'source') as Asset['source'],
    createdAt: str(row, 'created_at'),
  }
}

function toCreation(row: Row): Creation {
  return {
    id: str(row, 'id'),
    projectId: strOrNull(row, 'project_id'),
    modelId: str(row, 'model_id'),
    vendor: str(row, 'vendor'),
    params: json(row['params_json']) as GenerationParams,
    status: str(row, 'status') as CreationStatus,
    vendorJobId: strOrNull(row, 'vendor_job_id'),
    attempts: num(row, 'attempts'),
    quotedCredits: num(row, 'quoted_credits'),
    costUsd: numOrNull(row, 'cost_usd'),
    assetId: strOrNull(row, 'asset_id'),
    error: strOrNull(row, 'error'),
    idempotencyKey: strOrNull(row, 'idempotency_key'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  }
}

function toLedger(row: Row): LedgerEntry {
  return {
    id: num(row, 'id'),
    creationId: strOrNull(row, 'creation_id'),
    type: str(row, 'type') as LedgerType,
    amount: num(row, 'amount'),
    note: strOrNull(row, 'note'),
    createdAt: str(row, 'created_at'),
  }
}

function toProject(row: Row): Project {
  return {
    id: str(row, 'id'),
    title: str(row, 'title'),
    brief: str(row, 'brief'),
    mode: str(row, 'mode') as Project['mode'],
    style: str(row, 'style'),
    aspectRatio: str(row, 'aspect_ratio') as Project['aspectRatio'],
    resolution: str(row, 'resolution') as Project['resolution'],
    audio: num(row, 'audio') === 1,
    imageModel: str(row, 'image_model'),
    videoModel: str(row, 'video_model'),
    budgetCredits: num(row, 'budget_credits'),
    finalAssetId: strOrNull(row, 'final_asset_id'),
    finalHash: strOrNull(row, 'final_hash'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  }
}

function toCharacter(row: Row): Character {
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    name: str(row, 'name'),
    description: str(row, 'description'),
    refAssetId: strOrNull(row, 'ref_asset_id'),
    refHash: strOrNull(row, 'ref_hash'),
  }
}

function toLocation(row: Row): Location {
  return { ...toCharacter(row) }
}

function toShot(row: Row, characterIds: Id[]): Shot {
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    idx: num(row, 'idx'),
    locationId: str(row, 'location_id'),
    characterIds,
    description: str(row, 'description'),
    camera: str(row, 'camera'),
    dialogue: str(row, 'dialogue'),
    durationS: num(row, 'duration_s'),
    keyframeAssetId: strOrNull(row, 'keyframe_asset_id'),
    keyframeHash: strOrNull(row, 'keyframe_hash'),
    clipAssetId: strOrNull(row, 'clip_asset_id'),
    clipHash: strOrNull(row, 'clip_hash'),
  }
}

function toRun(row: Row): Run {
  return {
    id: str(row, 'id'),
    projectId: strOrNull(row, 'project_id'),
    kind: str(row, 'kind'),
    status: str(row, 'status') as RunStatus,
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  }
}

function toEvent(row: Row): TraceEvent {
  return {
    id: str(row, 'id'),
    runId: str(row, 'run_id'),
    parentId: strOrNull(row, 'parent_id'),
    type: str(row, 'type') as EventType,
    name: str(row, 'name'),
    input: json(row['input_json']),
    output: json(row['output_json']),
    error: strOrNull(row, 'error'),
    inputTokens: num(row, 'input_tokens'),
    outputTokens: num(row, 'output_tokens'),
    costUsd: num(row, 'cost_usd'),
    startedAt: str(row, 'started_at'),
    endedAt: strOrNull(row, 'ended_at'),
  }
}
