import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useState } from 'react'
// Type-only: the ctx.locale service merge.  Erased by the build, which is what
// makes it safe — a VALUE import of that package would throw at
// materialization, because the client closure resolves only a fixed seed table
// and it is not in the table.  See scripts/build.mjs.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { ColumnarStoreView, ViewerView, type DocumentBodyProps } from './components/ViewerView'
import { type Appearance, observeAppearance, readAppearance } from './core/appearance'
import { requestSelection } from './core/selection-request'
import { drawingClientDomain, pdfClientDomain, type ViewClientDomain } from './domains'
import { en, NAMESPACE, zh } from './locales'

/**
 * The browser-side registry this half provides to view packages.
 *
 * A domain package supplies one descriptor: its extensions, its route and page,
 * its tab title, and whether its view answers drawing-entity queries. The
 * shared package owns every registration. The service also carries
 * `requestSelection`, because the selection a tool asks a pane to show has to
 * reach the one table the shared pane reads (see `core/selection-request.ts`).
 */
export interface ViewClientService {
  registerDomain(domain: ViewClientDomain): () => void
  requestSelection(address: string, selection: string): void
}

export const VIEW_CLIENT_SERVICE = 'iaxViewClient'

export const inject = ['slots', 'documentPreviews', 'locale']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }))
  const t = ctx.locale.bind(NAMESPACE)

  /**
   * Register one domain's preview and pane.
   *
   * The disposers are collected rather than relying on the plugin scope: the
   * shared plugin stays loaded for the process, so a domain package unloading
   * has to be able to take its own preview down.
   */
  const registerDomain = (domain: ViewClientDomain): (() => void) => {
    const disposers: Array<() => void> = []
    const add = (dispose: unknown): void => {
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    }

    const columnar = domain.columnarExtensions ?? []
    const documentExtensions = domain.extensions.filter(extension => !columnar.includes(extension))

    if (documentExtensions.length > 0) {
      add(ctx.effect(() => ctx.documentPreviews.register({
        id: domain.previewId,
        extensions: [...documentExtensions],
        binaryExtensions: [...documentExtensions],
        // A function and not a string, because the harness re-renders the tab when
        // the language changes and asks again.
        title: domain.title,
        loading: 'bytes-complete',
        wrap: false,
      })))

      /**
       * The pane, plus the appearance the embedded view has to be told about.
       *
       * The view inside the iframe is a separate document with no access to
       * anything here — not to the harness's theme, not to its locale registry —
       * so the two facts it needs travel as query parameters on the frame's URL.
       * Written as a wrapper because the viewer is a slot body and receives the
       * slot's props and nothing else.
       */
      const Body = (props: DocumentBodyProps): JSX.Element => {
        const [appearance, setAppearance] = useState<Appearance>(readAppearance)
        useEffect(() => observeAppearance(setAppearance), [])
        return <ViewerView {...props} domain={domain} appearance={appearance} />
      }

      add(ctx.effect(() =>
        ctx.slots.inject('sidebar.right.tab.document', () =>
          ctx.slots.register(
            { name: 'sidebar.right.tab.document', key: domain.previewId, locale: NAMESPACE },
            Body,
          ),
        ),
      ))
    }

    /**
     * The columnar-store pane, which owns its content instead of reading it.
     *
     * `loading: 'renderer'` is the whole of the fix this registration exists for:
     * the harness hands the pane a revision and starts no read, so opening a
     * large `.iamh` no longer spends its first seconds turning the file into
     * bytes for a wasm view that cannot read it.
     */
    const columnarPreviewId = domain.columnarPreviewId
    if (columnarPreviewId !== undefined && columnar.length > 0) {
      add(ctx.effect(() => ctx.documentPreviews.register({
        id: columnarPreviewId,
        extensions: [...columnar],
        binaryExtensions: [...columnar],
        title: domain.title,
        loading: 'renderer',
        wrap: false,
      })))

      const ColumnarBody = (props: DocumentBodyProps): JSX.Element =>
        <ColumnarStoreView {...props} domain={domain} />

      add(ctx.effect(() =>
        ctx.slots.inject('sidebar.right.tab.document', () =>
          ctx.slots.register(
            { name: 'sidebar.right.tab.document', key: columnarPreviewId, locale: NAMESPACE },
            ColumnarBody,
          ),
        ),
      ))
    }

    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }

  const service: ViewClientService = { registerDomain, requestSelection }
  ;(ctx as unknown as { provide: (name: string, value: unknown) => void })
    .provide('iaxViewClient', service)

  // The shared 2D domain is this package's own.
  registerDomain(drawingClientDomain(() => t('previewTitleDrawing')))
  registerDomain(pdfClientDomain(() => t('previewTitlePdf')))
}
