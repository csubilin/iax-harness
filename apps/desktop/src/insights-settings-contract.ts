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

/** Localized copy rendered by the isolated settings document. */
export interface InsightsSettingsCopy {
  /** Window and page title. */
  readonly title: string
  /** One-sentence explanation of what sharing does. */
  readonly intro: string
  /** Label for the ingest base URL field. */
  readonly endpoint: string
  /** Label for the write-only ingest token field. */
  readonly token: string
  /** Label for the consent switch that enables sharing. */
  readonly enabled: string
  /** Label for the automatic aggregate-signal switch. */
  readonly aggregate: string
  /** Save button label. */
  readonly save: string
  /** Close button label. */
  readonly close: string
  /** Confirmation shown after a successful save. */
  readonly saved: string
  /** Validation error for the ingest base URL. */
  readonly endpointError: string
  /** Validation error for the ingest token. */
  readonly tokenError: string
}

/** One settings read together with the copy that renders it. */
export interface InsightsSettingsView {
  /** Stored values shown by the form. */
  readonly settings: InsightsSettings
  /** Copy in the Desktop's current language. */
  readonly copy: InsightsSettingsCopy
}

/** Channels owned by the isolated settings document. */
export const INSIGHTS_SETTINGS_IPC = {
  get: 'dsh-insights-settings:get',
  save: 'dsh-insights-settings:save',
  close: 'dsh-insights-settings:close',
} as const
