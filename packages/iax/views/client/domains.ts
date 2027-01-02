/**
 * One view domain, as the shared browser half needs it.
 *
 * The host descriptor (`host/domains.ts`) carries the server route and the
 * native executable; this one carries only what the pane draws. `title` is a
 * function because the harness asks again when the language changes.
 */
export interface ViewClientDomain {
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

/** The shared 2D domain; its title comes from this package's own locale. */
export function drawingClientDomain(title: () => string): ViewClientDomain {
  return {
    id: 'drawing',
    route: '/iam-drawingview',
    page: 'IaxDrawingView.html',
    extensions: ['iaxp'],
    previewId: '@deepseek-ai/iam-drawingview',
    frameTitle: { browse: 'Drawing 2D Browse', edit: 'Drawing 2D Edit' },
    drawingQueries: true,
    title,
  }
}

/** The 3D PDF domain; its title comes from this package's own locale. */
export function pdfClientDomain(title: () => string): ViewClientDomain {
  return {
    id: 'pdf',
    route: '/iam-pdfview',
    page: 'IaxPdfView.html',
    extensions: ['pdf'],
    previewId: '@deepseek-ai/iam-pdfview',
    frameTitle: { browse: 'PDF 3D', edit: 'PDF 3D' },
    title,
  }
}
