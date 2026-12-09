/** The algorithm improvement settings row; the settings shell owns the card chrome. */

import { useCallback, type ReactElement } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { AlgorithmInsightsKey } from './locales.ts'

/** The two settings the reporter exposes to this row. */
export interface AlgorithmInsightsSettings {
  aggregateSignals: boolean
}

/** Row face injected by the plugin. */
export interface AlgorithmInsightsFace {
  hooks: { form: ConfigForm<AlgorithmInsightsSettings> }
  setEnabled(enabled: boolean): Promise<void>
}

/**
 * Render the aggregate-signal switch.
 * @param props - slot runtime, injected form, and localized copy.
 * @returns the settings row.
 */
export function AlgorithmInsightsRow({
  useForm, setEnabled, t,
}: PropsRuntime<'settings.general.group.data.item'> & PropsLocale<'algorithmInsights'> & InjectFace<AlgorithmInsightsFace>): ReactElement {
  const form = useForm(value => value)
  const onChange = useCallback((enabled: boolean) => { void setEnabled(enabled) }, [setEnabled])
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
      <div>
        <div style={{ fontWeight: 500 }}>{t('title')}</div>
        <div style={{ opacity: 0.7 }}>{t('description')}</div>
      </div>
      <Switch
        checked={form.value?.aggregateSignals === true}
        label={t('title')}
        disabled={form.status !== 'ready' || !form.writable}
        onChange={onChange}
      />
    </div>
  )
}

export type { AlgorithmInsightsKey }
