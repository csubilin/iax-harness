/** Isolated bridge for the shell-owned shared-insights-host settings form. */

import { contextBridge, ipcRenderer } from 'electron'
import {
  INSIGHTS_SETTINGS_IPC,
  type InsightsSettings,
  type InsightsSettingsSaveResult,
} from './insights-settings-contract.ts'

const api = {
  get: (): Promise<InsightsSettings> => ipcRenderer.invoke(INSIGHTS_SETTINGS_IPC.get) as Promise<InsightsSettings>,
  save: (settings: InsightsSettings): Promise<InsightsSettingsSaveResult> =>
    ipcRenderer.invoke(INSIGHTS_SETTINGS_IPC.save, settings) as Promise<InsightsSettingsSaveResult>,
  close: (): void => { ipcRenderer.send(INSIGHTS_SETTINGS_IPC.close) },
}

if (location.href === 'dsh-app://shell/insights-settings.html') {
  contextBridge.exposeInMainWorld('dshInsightsSettings', api)
}
