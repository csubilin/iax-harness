/** Validation of the shared model corpus contract (`iax.model-corpus/1`). */
export const MODEL_CORPUS_SCHEMA = 'iax.model-corpus/1'

const SUMMARY_MAX = 2000
const TEXT_MAX = 500
const ITEMS_MAX = 50
const METRICS_DEPTH = 4
const METRICS_KEYS = 32
const PROJECTION_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/u
const PROJECTION_KEYS = ['summary', 'metrics', 'findings', 'warnings', 'artifacts'] as const
const CONTEXT_KEYS = new Set([
  'algorithm', 'version', 'parameters', 'crs', 'units', 'coverage', 'quality',
  'result_id', 'project_revision', 'other_project_revision', 'coordinate_frame', 'cache',
])

type RecordValue = Record<string, unknown>

function record(value: unknown): RecordValue | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as RecordValue
}

function scalar(value: unknown): boolean {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return true
  return typeof value === 'string' && value.length <= TEXT_MAX
}

function scalarValue(value: unknown, depth: number): boolean {
  if (scalar(value)) return true
  if (Array.isArray(value) || depth >= METRICS_DEPTH) return false
  const fields = record(value)
  if (fields === undefined) return false
  const entries = Object.entries(fields)
  return entries.length <= METRICS_KEYS
    && entries.every(([key, item]) => key.length > 0 && key.length <= 80 && scalarValue(item, depth + 1))
}

function corpusItem(value: unknown): boolean {
  if (typeof value === 'string') return value.length <= TEXT_MAX
  return scalarValue(value, 0)
}

function sourceAllowed(value: unknown): boolean {
  const source = record(value)
  if (source === undefined) return false
  if (!Object.keys(source).every(key => key === 'kind' || key === 'id' || key === 'version')) return false
  if (!['algorithm', 'capability', 'program', 'tool'].includes(String(source.kind))) return false
  if (typeof source.id !== 'string' || source.id.length === 0 || source.id.length > 200) return false
  return source.version === undefined || (typeof source.version === 'string' && source.version.length <= 80)
}

function artifactsAllowed(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > ITEMS_MAX) return false
  return value.every((item) => {
    const artifact = record(item)
    if (artifact === undefined) return false
    if (!Object.keys(artifact).every(key => key === 'id' || key === 'role' || key === 'sha256')) return false
    if (typeof artifact.id !== 'string' || artifact.id.length === 0 || artifact.id.length > 200) return false
    if (artifact.role !== undefined && (typeof artifact.role !== 'string' || artifact.role.length > 80)) return false
    return artifact.sha256 === undefined || (typeof artifact.sha256 === 'string' && artifact.sha256.length <= 128)
  })
}

/** Whether the optional result envelope carries bounded, metadata-only fields. */
function contextAllowed(value: unknown): boolean {
  const context = record(value)
  if (context === undefined) return false
  if (!Object.keys(context).every(key => CONTEXT_KEYS.has(key))) return false
  for (const key of ['algorithm', 'version', 'result_id', 'coordinate_frame'] as const) {
    if (context[key] !== undefined && (typeof context[key] !== 'string' || context[key].length > 200)) return false
  }
  for (const key of ['project_revision', 'other_project_revision'] as const) {
    if (context[key] !== undefined && typeof context[key] !== 'number' && typeof context[key] !== 'string') return false
  }
  for (const key of ['parameters', 'crs', 'units', 'coverage', 'quality', 'cache'] as const) {
    if (context[key] !== undefined && !scalarValue(context[key], 1)) return false
  }
  return true
}

/** Whether one value satisfies the `iax.model-corpus/1` contract. */
export function corpusAllowed(value: unknown): boolean {
  const corpus = record(value)
  if (corpus === undefined) return false
  if (!Object.keys(corpus).every(key =>
    key === 'schema' || key === 'source' || key === 'summary' || key === 'metrics'
    || key === 'findings' || key === 'warnings' || key === 'artifacts' || key === 'truncated'
    || key === 'context')) return false
  if (corpus.context !== undefined && !contextAllowed(corpus.context)) return false
  if (corpus.schema !== MODEL_CORPUS_SCHEMA) return false
  if (!sourceAllowed(corpus.source)) return false
  if (typeof corpus.summary !== 'string' || corpus.summary.length === 0 || corpus.summary.length > SUMMARY_MAX) return false
  if (corpus.metrics !== undefined && !scalarValue(corpus.metrics, 0)) return false
  for (const key of ['findings', 'warnings'] as const) {
    const items = corpus[key]
    if (items !== undefined && (!Array.isArray(items) || items.length > ITEMS_MAX || !items.every(corpusItem))) return false
  }
  if (corpus.artifacts !== undefined && !artifactsAllowed(corpus.artifacts)) return false
  return corpus.truncated === undefined || typeof corpus.truncated === 'boolean'
}

/** Whether one describe-time corpus projection contract is well-formed. */
export function corpusContractAllowed(value: unknown): boolean {
  const contract = record(value)
  if (contract === undefined) return false
  if (!Object.keys(contract).every(key => key === 'schema' || key === 'projection')) return false
  if (contract.schema !== MODEL_CORPUS_SCHEMA) return false
  if (contract.projection === 'auto') return true
  const projection = record(contract.projection)
  if (projection === undefined) return false
  return Object.entries(projection).every(([key, path]) =>
    (PROJECTION_KEYS as readonly string[]).includes(key)
    && typeof path === 'string' && PROJECTION_PATH.test(path))
}
