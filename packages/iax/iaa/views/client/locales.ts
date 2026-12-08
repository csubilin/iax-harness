import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    iaaArchitectureView: keyof typeof zh
  }
}

/** The strings the Architecture package itself adds to the shared pane. */
export const zh = {
  previewTitleArchitecture: '建筑 3D',
} satisfies Record<string, string>

/** English, checked complete against the Chinese key set. */
export const en = {
  previewTitleArchitecture: 'Architecture 3D',
} satisfies Record<keyof typeof zh, string>

/** The namespace this file's dictionaries are registered under. */
export const NAMESPACE = 'iaaArchitectureView'
