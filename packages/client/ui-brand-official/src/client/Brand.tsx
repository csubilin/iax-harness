import { IamBrandMark } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the official mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation.
 * @returns the IAM mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <IamBrandMark size={size} />
}

/**
 * Render the official name artwork without its independently slotted mark.
 *
 * The host's brand row owns the typography (size, weight, tracking), so the
 * occupant supplies the words only. The name comes from the sidebar dictionary
 * so the Chinese UI reads 智图工坊 and every other language reads SmartWorks.
 * @param t - sidebar-namespace translate seat injected by the slot registration.
 * @returns the product name.
 */
export function OfficialBrandName({ t }: { readonly t: (key: 'brand.name') => string }) {
  return <span>{t('brand.name')}</span>
}
