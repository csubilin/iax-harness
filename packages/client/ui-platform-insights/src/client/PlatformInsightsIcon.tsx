/** The sidebar's Platform insights glyph; the sidebar owns the button and label. */

import type { ReactNode } from 'react'
import { IconInfoOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the console glyph at the requested edge.
 * @param props - the sidebar's icon share.
 * @returns the icon element.
 */
export function PlatformInsightsIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconInfoOutlineRegular size={size} />
}
