/** Isolated modal form for the Desktop's shared insights host settings. */

import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import {
  INSIGHTS_SETTINGS_IPC,
  type InsightsSettingsCopy,
  type InsightsSettingsSaveResult,
  type InsightsSettingsView,
} from './insights-settings-contract.ts'
import {
  readInsightsSettings,
  saveInsightsSettings,
  validateInsightsSettings,
} from './insights-settings.ts'
import type { DesktopMessages } from './locale.ts'

const page = 'dsh-app://shell/insights-settings.html'

/**
 * Own the settings window and its IPC. Values are stored outside the Harness
 * profile; the Host reads them from the environment on its next start.
 */
export class DesktopInsightsSettingsWindow {
  private window: BrowserWindow | undefined

  /**
   * @param getParent - Current main window, if any.
   * @param userData - Electron userData directory.
   * @param preload - Bundled isolated preload.
   * @param messages - Current Desktop locale messages, so the form follows the app language.
   */
  constructor(
    private readonly getParent: () => BrowserWindow | undefined,
    private readonly userData: string,
    private readonly preload: string,
    private readonly messages: () => DesktopMessages,
  ) {
    ipcMain.handle(INSIGHTS_SETTINGS_IPC.get, async (event): Promise<InsightsSettingsView> => {
      this.owned(event)
      return { settings: await readInsightsSettings(this.userData), copy: this.copy() }
    })
    ipcMain.handle(INSIGHTS_SETTINGS_IPC.save, async (event, value: unknown): Promise<InsightsSettingsSaveResult> => {
      this.owned(event)
      const validated = validateInsightsSettings(value)
      if (!validated.ok) return { ok: false, field: validated.field }
      await saveInsightsSettings(this.userData, validated.settings)
      return { ok: true, restartRequired: true }
    })
    ipcMain.on(INSIGHTS_SETTINGS_IPC.close, (event) => {
      if (!this.owned(event, false)) return
      this.window?.close()
    })
  }

  /** Show the settings window, or focus it when already open. */
  show(): void {
    if (this.window !== undefined && !this.window.isDestroyed()) {
      this.window.show()
      this.window.focus()
      return
    }
    const parent = this.getParent()
    const window = new BrowserWindow({
      width: 560,
      height: 520,
      ...(parent === undefined || parent.isDestroyed() ? {} : { parent, modal: true }),
      show: false,
      minimizable: false,
      maximizable: false,
      title: this.copy().title,
      webPreferences: {
        preload: this.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    window.removeMenu()
    window.once('ready-to-show', () => { window.show() })
    window.on('closed', () => {
      if (this.window === window) this.window = undefined
    })
    this.window = window
    void window.loadURL(page).catch((error: unknown) => {
      console.error('desktop insights settings: page failed to load', error)
      window.close()
    })
  }

  /** Localized copy for the isolated settings document. */
  private copy(): InsightsSettingsCopy {
    const messages = this.messages()
    return {
      title: messages.insightsTitle,
      intro: messages.insightsIntro,
      endpoint: messages.insightsEndpoint,
      token: messages.insightsToken,
      enabled: messages.insightsEnabled,
      aggregate: messages.insightsAggregate,
      save: messages.insightsSave,
      close: messages.insightsClose,
      saved: messages.insightsSaved,
      endpointError: messages.insightsEndpointError,
      tokenError: messages.insightsTokenError,
    }
  }

  /** Whether an IPC sender is the owned settings document. */
  private owned(event: IpcMainInvokeEvent | IpcMainEvent, strict = true): boolean {
    const window = this.window
    const matches = window !== undefined && !window.isDestroyed() && event.sender === window.webContents
    if (!matches && strict) throw /* plain-error: An unowned renderer is a main-process invariant violation; it is logged, not returned to a user. */ new Error('desktop insights settings: rejected IPC from an unowned renderer')
    return matches
  }
}
