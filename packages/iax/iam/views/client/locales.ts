import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    iamMiningView: keyof typeof zh
  }
}

/**
 * The strings the Mining package itself adds to the shared pane: the tabs that
 * open a Mining document, and the card a `iam_mining_show` call leaves.
 */
export const zh = {
  previewTitleMining: '矿山 3D',

  // The card a "显示…" call leaves in the conversation. Its data is the tool
  // result's presentation metadata, which is why these words are the pane's and
  // not MiningRepository's: the tool is a host process that knows nothing about
  // what language this page is in.
  showPreparing: '正在定位选择…',
  showUntitled: '选择集',
  showRefused: '这个选择无法显示',
  showOpen: '在面板中打开',
  showNative: '已在原生编辑器中打开',
} satisfies Record<string, string>

/** English, checked complete against the Chinese key set. */
export const en = {
  previewTitleMining: 'Mining 3D',
  showPreparing: 'Resolving the selection…',
  showUntitled: 'Selection',
  showRefused: 'This selection could not be shown',
  showOpen: 'Open in panel',
  showNative: 'Opened in the native editor',
} satisfies Record<keyof typeof zh, string>

/** The namespace this file's dictionaries are registered under. */
export const NAMESPACE = 'iamMiningView'
