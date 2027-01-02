import { describe, expect, it } from 'vitest'
import { classifyFailure, classifyValue } from '../src/classification.ts'

describe('algorithm outcome classification', () => {
  it('treats a zero-result search as a gap', () => {
    expect(classifyValue('iac_algorithm_search', { query: 'Volume Boolean' }, { total: 0, entries: [] }))
      .toMatchObject({ outcome: 'gap', reason: 'search-zero', queryText: 'boolean volume' })
  })

  it('treats an unknown id as a gap rather than a failure', () => {
    expect(classifyValue(
      'iac_algorithm_run',
      { id: 'geometry.nope' },
      { ok: false, refused: 'Unknown algorithm id "geometry.nope". Call iac_algorithm_search to list ids.' },
    )).toMatchObject({ outcome: 'gap', reason: 'unknown-id', algorithm: 'geometry.nope' })
  })

  it('separates a missing input from a failure', () => {
    expect(classifyValue('iac_algorithm_run', { id: 'geometry.x' }, { ok: false, needs_input: true }))
      .toMatchObject({ outcome: 'input', reason: 'needs-input' })
  })

  it('reads a status-3 refusal as a refusal', () => {
    expect(classifyValue('iac_algorithm_run', { id: 'geometry.x' }, { ok: false, status: 3, refused: 'budget' }))
      .toMatchObject({ outcome: 'refusal', reason: 'status-3', algorithm: 'geometry.x' })
  })

  it('does not report invalid arguments', () => {
    expect(classifyFailure('iac_algorithm_run', { id: 'geometry.x' }, {
      code: 'INVALID_ARGS', message: 'invalid arguments',
    })).toMatchObject({ outcome: 'input', reason: 'invalid-args' })
  })

  it('reports a bridge timeout as a failure', () => {
    expect(classifyFailure('iac_algorithm_run', { id: 'geometry.x' }, {
      code: 'ALGORITHM_BRIDGE_TIMEOUT', message: 'did not finish',
    })).toMatchObject({ outcome: 'failure', reason: 'timeout', algorithm: 'geometry.x' })
  })

  it('ignores unrelated tools', () => {
    expect(classifyValue('iam_mine_describe', {}, { total: 0 })).toBeUndefined()
  })
})
