import type { Context } from '@deepseek-ai/cordis'
// Type-only: the ctx.locale service merge.  Erased by the build, which is what
// makes it safe — a VALUE import of that package would throw at
// materialization, because the client closure resolves only a fixed seed table.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { en, NAMESPACE, zh } from './locales'

/** The shared browser registry; this package contributes the Civil descriptor. */
export const inject = ['iaxViewClient', 'locale']

/** One domain descriptor, in the shape the shared browser half accepts. */
interface CivilClientDomain {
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
  registerDomain(domain: CivilClientDomain): () => void
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }))
  const t = ctx.locale.bind(NAMESPACE)
  const viewClient = (ctx as unknown as { iaxViewClient: ViewClientService }).iaxViewClient

  ctx.effect(() => viewClient.registerDomain({
    id: 'civil',
    route: '/iam-civilview',
    page: 'IacCivilView.html',
    extensions: ['iac', 'iach'],
    previewId: '@deepseek-ai/iam-civilview',
    frameTitle: { browse: 'Civil 3D Browse', edit: 'Civil 3D Browse' },
    title: () => t('previewTitleCivil'),
  }))
}
