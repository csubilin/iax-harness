/**
 * Algorithm improvement settings plugin: one General → Data row backed by the
 * reporter's Host configuration form, plus the report action on failed
 * algorithm tool cards.
 * @module @deepseek-ai/dsh-client-ui-algorithm-insights/client
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { AlgorithmInsightsRow, type AlgorithmInsightsFace, type AlgorithmInsightsSettings } from './AlgorithmInsightsRow.tsx'
import { AlgorithmReportAction, type AlgorithmReportActionFace } from './AlgorithmReportAction.tsx'
import { de, en, es, fr, ja, pt, ru, zh, type AlgorithmInsightsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Algorithm improvement settings copy. */
    algorithmInsights: AlgorithmInsightsKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'algorithmInsights'

/** Host plugin entry id whose configuration the row edits. */
const HOST_NAMESPACE = 'iax-algorithm-insights'

/** Services the row and the tool-card action need. */
export const inject = ['slots', 'locale', 'configForms', 'uiSession']

/**
 * Register the settings row while the reporter's Host form is served.
 * @param ctx - Client plugin context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh, ja, es, fr, de, ru, pt }), 'ui-algorithm-insights: dictionaries')
  const form: ConfigForm<AlgorithmInsightsSettings> = ctx.configForms.get(HOST_NAMESPACE)
  const face = (): AlgorithmInsightsFace => ({
    hooks: { form },
    async setEnabled(enabled: boolean): Promise<void> {
      try {
        await form.set('aggregateSignals', enabled)
      } catch (_error) {
        // The form keeps the accepted value; the switch reflects it on the next snapshot.
      }
    },
  })
  ctx.effect(() => ctx.configForms.whileServed([HOST_NAMESPACE], () => ctx.slots.inject('settings.general.group.data.item', () =>
    ctx.slots.register({
      name: 'settings.general.group.data.item',
      id: 'algorithm-insights',
      order: 91,
      locale: NS,
      inject: face,
    }, AlgorithmInsightsRow))))
  ctx.effect(() => ctx.slots.inject('tool.call.actions', () => ctx.slots.register({
    name: 'tool.call.actions',
    id: 'algorithm-report',
    locale: NS,
    inject: (): AlgorithmReportActionFace => ({
      hooks: { pending: ctx.uiSession.pendingInteractions },
      reveal: (sessionId, callId) => ctx.get('userQuestionPanels')?.reveal(sessionId, callId) ?? false,
    }),
  }, AlgorithmReportAction)))
}
