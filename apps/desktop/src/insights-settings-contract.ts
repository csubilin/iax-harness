/** Shared types and private channels for the Desktop shared-insights-host settings. */

/** Host endpoint and write-only ingest token used by the Desktop reporter. */
export interface InsightsSettings {
  /** Ingest base URL, such as `http://192.168.1.10:8899/insights/v1`, or empty when sharing is off. */
  readonly endpoint: string
  /** Write-only ingest token sent as a bearer credential. */
  readonly token: string
  /** Whether consented uploads may leave this machine. */
  readonly enabled: boolean
  /** Whether content-free outcome events also upload automatically. */
  readonly aggregateSignals: boolean
}

/** One validation failure at the Desktop settings boundary. */
export type InsightsSettingsFailure = 'endpoint' | 'token'

/** Save outcome; `restartRequired` is true because the Host reads these values at startup. */
export type InsightsSettingsSaveResult =
  | { readonly ok: true; readonly restartRequired: true }
  | { readonly ok: false; readonly field: InsightsSettingsFailure }

/** Channels owned by the isolated settings document. */
export const INSIGHTS_SETTINGS_IPC = {
  get: 'dsh-insights-settings:get',
  save: 'dsh-insights-settings:save',
  close: 'dsh-insights-settings:close',
} as const
