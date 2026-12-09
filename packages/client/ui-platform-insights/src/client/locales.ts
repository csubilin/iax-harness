/** Console copy. The panel registers every shipped locale; untranslated entries fall back to English. */

export const en = {
  title: 'Platform insights',
  tokenLabel: 'Admin token',
  tokenPlaceholder: 'Paste the admin token',
  refresh: 'Refresh',
  overview: 'Overview',
  errors: 'Errors',
  demands: 'Demands',
  submissions: 'Submissions',
  empty: 'Nothing here yet.',
  loading: 'Loading…',
  unauthorized: 'The admin token is missing or was rejected.',
  unknownError: 'The request failed.',
  outcomes: 'Outcome events',
  reports: 'Reports',
  clusters: 'Error clusters',
  submissionCount: 'Submissions',
  distinctUsers: 'Users',
  events: 'Events',
  lastSeen: 'Last seen',
  received: 'Received',
  scope: 'Scope',
  files: 'Files',
  download: 'Download',
  domain: 'Domain',
  algorithm: 'Algorithm',
  reason: 'Reason',
  code: 'Code',
  status: 'Status',
  key: 'Request',
  actions: 'Actions',
  accept: 'Accept',
  reject: 'Reject',
  needsReview: 'Needs review',
  planned: 'Planned',
  done: 'Done',
  wontfix: "Won't fix",
  open: 'Open',
  noToken: 'Enter the token configured for this deployment.',
} as const

/** Translation key set shared by every locale. */
export type PlatformInsightsKey = keyof typeof en

/** Chinese copy. */
export const zh: Record<PlatformInsightsKey, string> = {
  title: '平台管理台',
  tokenLabel: '管理 token',
  tokenPlaceholder: '粘贴管理 token',
  refresh: '刷新',
  overview: '概览',
  errors: '错误',
  demands: '需求',
  submissions: '提交',
  empty: '暂时没有数据。',
  loading: '加载中…',
  unauthorized: '管理 token 缺失或被拒绝。',
  unknownError: '请求失败。',
  outcomes: '结果事件',
  reports: '报告',
  clusters: '错误簇',
  submissionCount: '提交',
  distinctUsers: '用户数',
  events: '次数',
  lastSeen: '最近',
  received: '接收时间',
  scope: '范围',
  files: '文件',
  download: '下载',
  domain: '领域',
  algorithm: '算法',
  reason: '原因',
  code: '错误码',
  status: '状态',
  key: '请求',
  actions: '操作',
  accept: '接受',
  reject: '拒绝',
  needsReview: '待评审',
  planned: '已计划',
  done: '已完成',
  wontfix: '不处理',
  open: '待处理',
  noToken: '请输入本部署配置的管理 token。',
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
