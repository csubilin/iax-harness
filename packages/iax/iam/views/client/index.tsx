import type { Context } from '@deepseek-ai/cordis'
// Type-only: the ctx.locale service merge.  Erased by the build, which is what
// makes it safe — a VALUE import of that package would throw at
// materialization, because the client closure resolves only a fixed seed table.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { MiningShowRow, type ObservableLike, type ShowRowInjected } from './components/MiningShowRow'
import { MINING_SHOW } from './core/mining-show'
import { en, NAMESPACE, zh } from './locales'

/** The shared browser registry; this package contributes the Mining descriptor. */
export const inject = ['iaxViewClient', 'locale', 'slots', 'sidebarRight']

/** One domain descriptor, in the shape the shared browser half accepts. */
interface MiningClientDomain {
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
  registerDomain(domain: MiningClientDomain): () => void
  requestSelection(address: string, selection: string): void
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }))
  const t = ctx.locale.bind(NAMESPACE)
  const viewClient = (ctx as unknown as { iaxViewClient: ViewClientService }).iaxViewClient

  /**
   * The row a `iam_mining_show` call leaves, and the one automatic open.
   *
   * The selection reaches the shared pane through `viewClient.requestSelection`:
   * the table has to be the one the pane reads, and that table belongs to the
   * shared package.
   */
  ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
    {
      name: 'tool.call.toolview', key: MINING_SHOW, locale: NAMESPACE,
      inject: (): ShowRowInjected => ({
        openPanel: (address: string) => { ctx.sidebarRight.openResource(address) },
        sidebarMounted: ctx.sidebarRight.mounted as unknown as ObservableLike<string | undefined>,
        requestSelection: (address, selection) => viewClient.requestSelection(address, selection),
      }),
    },
    MiningShowRow,
  )), 'iam-views: the show card')

  ctx.effect(() => viewClient.registerDomain({
    id: 'mining',
    route: '/iam-miningview',
    page: 'IamMiningView.html',
    extensions: ['iam', 'iamh'],
    columnarExtensions: ['iamh'],
    previewId: '@deepseek-ai/iam-miningview',
    columnarPreviewId: '@deepseek-ai/iam-miningview-columnar',
    frameTitle: { browse: 'Mining 3D Browse', edit: 'Mining 3D Edit' },
    title: () => t('previewTitleMining'),
  }))
}
