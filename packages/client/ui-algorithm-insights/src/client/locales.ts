/** Settings row copy. Every shipped locale is registered; untranslated entries fall back to English. */

export const en = {
  title: 'Algorithm improvement data',
  description: 'Send anonymous algorithm gap and failure counts. No prompts, results, or files are included.',
  reportAction: 'Report this problem',
} as const

/** Translation key set shared by every locale. */
export type AlgorithmInsightsKey = keyof typeof en

/** Chinese copy. */
export const zh: Record<AlgorithmInsightsKey, string> = {
  title: '算法改进数据',
  description: '发送匿名的算法缺口与失败计数。不包含提示词、结果或文件。',
  reportAction: '报告此问题',
}

/** English fallback for Japanese. */
export const ja = en
/** English fallback for Spanish. */
export const es = en
/** English fallback for French. */
export const fr = en
/** English fallback for German. */
export const de = en
/** English fallback for Russian. */
export const ru = en
/** English fallback for Portuguese. */
export const pt = en
