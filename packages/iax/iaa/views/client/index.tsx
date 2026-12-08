import type { Context } from '@deepseek-ai/cordis'
// Type-only: the ctx.locale service merge. Erased by the build.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { en, NAMESPACE, zh } from './locales'

/** The shared browser registry; this package contributes the Architecture descriptor. */
export const inject = ['iaxViewClient', 'locale']

/** One domain descriptor, in the shape the shared browser half accepts. */
interface ArchitectureClientDomain {
  readonly id: string
  readonly route: string
  readonly page: string
  readonly extensions: readonly string[]
  readonly columnarExtensions?: readonly string[]
  readonly previewId: string
  readonly columnarPreviewId?: string
  readonly frameTitle: { readonly browse: string; readonly edit: string }
  readonly drawingQueries?: boolean
  readonly title: () => string
}

interface ViewClientService {
  registerDomain(domain: ArchitectureClientDomain): () => void
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }))
  const t = ctx.locale.bind(NAMESPACE)
  const viewClient = (ctx as unknown as { iaxViewClient: ViewClientService }).iaxViewClient

  ctx.effect(() => viewClient.registerDomain({
    id: 'architecture',
    route: '/iaa-architectureview',
    page: 'IaaArchitectureView.html',
    extensions: ['iaa', 'iaah'],
    previewId: '@deepseek-ai/iaa-architectureview',
    frameTitle: { browse: 'Architecture 3D Browse', edit: 'Architecture 3D Browse' },
    title: () => t('previewTitleArchitecture'),
  }))
}
