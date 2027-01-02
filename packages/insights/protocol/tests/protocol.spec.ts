import { describe, expect, it } from 'vitest'
import {
  algorithmDomain,
  isAlgorithmDescribeTool,
  isAlgorithmRunTool,
  isAlgorithmSearchTool,
  labelMatchesScope,
  normalizeDemandKey,
} from '../src/index.ts'

describe('insights protocol', () => {
  it('maps tool names to domains', () => {
    expect(algorithmDomain('iaa_algorithm_run')).toBe('iaa')
    expect(algorithmDomain('iac_algorithm_run')).toBe('iac')
    expect(algorithmDomain('iam_algorithm_run')).toBe('iam')
    expect(algorithmDomain('iam_mine_describe')).toBe('iam')
    expect(algorithmDomain('other_tool')).toBeUndefined()
  })

  it('recognizes the three tool families', () => {
    expect(isAlgorithmRunTool('iam_algorithm_run')).toBe(true)
    expect(isAlgorithmSearchTool('iac_algorithm_search')).toBe(true)
    expect(isAlgorithmDescribeTool('iaa_algorithm_describe')).toBe(true)
    expect(isAlgorithmRunTool('iam_program_run')).toBe(false)
  })

  it('normalizes word order and case for demand keys', () => {
    expect(normalizeDemandKey('  Volume   BOOLEAN ')).toBe('boolean volume')
    expect(normalizeDemandKey('volume boolean')).toBe(normalizeDemandKey('Boolean Volume'))
  })

  it('matches an English or Chinese consent label', () => {
    expect(labelMatchesScope('Upload minimal report (metadata only)', 'minimal')).toBe(true)
    expect(labelMatchesScope('上传最小报告（仅元数据）', 'minimal')).toBe(true)
    expect(labelMatchesScope('Save locally only', 'local')).toBe(true)
    expect(labelMatchesScope('Do not report', 'none')).toBe(true)
    expect(labelMatchesScope('Do not report', 'session')).toBe(false)
  })
})
