/** Isolated modal form for the Desktop's shared insights host settings. */

import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import {
  INSIGHTS_SETTINGS_IPC,
  type InsightsSettings,
  type InsightsSettingsSaveResult,
} from './insights-settings-contract.ts'
import {
  readInsightsSettings,
  saveInsightsSettings,
  validateInsightsSettings,
} from './insights-settings.ts'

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
   */
  constructor(
    private readonly getParent: () => BrowserWindow | undefined,
    private readonly userData: string,
    private readonly preload: string,
  ) {
    ipcMain.handle(INSIGHTS_SETTINGS_IPC.get, (event): Promise<InsightsSettings> => {
      this.owned(event)
      return readInsightsSettings(this.userData)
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
      title: 'Shared insights host',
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

  /** Whether an IPC sender is the owned settings document. */
  private owned(event: IpcMainInvokeEvent | IpcMainEvent, strict = true): boolean {
    const window = this.window
    const matches = window !== undefined && !window.isDestroyed() && event.sender === window.webContents
    if (!matches && strict) throw new Error('desktop insights settings: rejected IPC from an unowned renderer')
    return matches
  }
}
