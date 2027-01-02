/**
 * Platform insights console plugin: one global panel and one sidebar entry.
 * The page reads the admin HTTP API with a token the operator enters; the
 * plugin never holds a Host service of its own.
 * @module @deepseek-ai/dsh-client-ui-platform-insights/client
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { PlatformInsightsIcon } from './PlatformInsightsIcon.tsx'
import { PlatformInsightsPage } from './PlatformInsightsPage.tsx'
import { de, en, es, fr, ja, pt, ru, zh, type PlatformInsightsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Console copy. */
    platformInsights: PlatformInsightsKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'platformInsights'

/** Panel id shared by the main slot and the sidebar entry. */
export const PANEL_ID = 'platform-insights'

/** Services the page and its registration need. */
export const inject = ['slots', 'locale', 'layout']

/**
 * Register the panel and its sidebar entry.
 * @param ctx - Client plugin context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh, ja, es, fr, de, ru, pt }), 'ui-platform-insights: dictionaries')
  const t = ctx.locale.bind(NS)

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: () => ({}),
  }, PlatformInsightsPage))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 90,
    label: () => t('title'),
    locale: NS,
  }, PlatformInsightsIcon))
}
