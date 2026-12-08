import { createHash, randomBytes } from 'node:crypto'

// Ids carry a prefix that says what they point at: crt_ creation, ast_ asset,
// prj_ project, chr_ character, loc_ location, sht_ shot, run_ run, evt_ event.
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

// Stable hash of a JSON-able value. Object keys are sorted so that the same
// inputs always give the same hash, whatever order they were written in.
export function hashOf(value: unknown): string {
  return sha256(stableStringify(value)).slice(0, 16)
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}
