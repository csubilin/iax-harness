/**
 * One view domain, as the shared host needs it.
 *
 * The shared package owns the route table, the event store, the tools and the
 * native bridge; a domain package supplies this descriptor. The descriptor is
 * deliberately data: the 2D domain below is the shared package's own, and the
 * Mining and Civil packages build theirs in their `apply`.
 */
export interface ViewDomain {
  /** The domain token the event schema, the tools and the native bridge use. */
  readonly id: string
  /** The route prefix this domain's files and endpoints are served under. */
  readonly route: string
  /** The page in the domain package's `vendor/` that the preview embeds. */
  readonly page: string
  /** Every suffix this domain's documents answer for, without the leading dot. */
  readonly extensions: readonly string[]
  /**
   * The suffixes among `extensions` whose container the browser build cannot read.
   *
   * These are not given to the ordinary preview: the browser half registers them
   * as a `renderer` preview, which is the harness's way of saying the pane owns
   * its own content. That pane then reads nothing and mounts no frame -- which is
   * the point, because the read of a large store was the whole of the wait before
   * the native actions could even be offered.
   */
  readonly columnarExtensions?: readonly string[]
  /** Prefix for this domain's two model-facing tools. */
  readonly toolPrefix: string
  /**
   * The tool that READS one of this domain's documents.
   *
   * The two view tools are shared and their text is written once, but the
   * sentences that name a tool are not: a Drawing session reads a file with
   * `describe_drawing` and a Mining session reads a project with
   * `iam_mine_describe`. The names live with the domain that publishes them.
   */
  readonly describeTool?: string
  /** The tool that opens one of this domain's documents in the pane, if any. */
  readonly openTool?: string
  /** The package id the browser half registers its preview under. */
  readonly previewId: string
  /** The package id for the columnar-store pane, where this domain has one. */
  readonly columnarPreviewId?: string
  /** Window title for the embedded document, by mode. */
  readonly frameTitle: { readonly browse: string; readonly edit: string }
  /** Native editor executable stem, without the platform's suffix. */
  readonly executable: string
  /** The domain package's vendored view directory, served under `route`. */
  readonly viewRoot: string
  /** Whether the host serves the Drawing entity-query route for this domain. */
  readonly drawingQueries?: boolean
  /** Native editor and module directory, when the profile configures one. */
  readonly nativeBinDir?: string
  /** SHX font directory the native editor resolves through ACAD. */
  readonly fontsDir?: string
}

/** The shared 2D domain: Drawing plots, `.iaxp`, rendered by `IaxDrawingView`. */
export function drawingDomain(
  viewRoot: string,
  config: { nativeBinDir?: string; fontsDir?: string } = {},
): ViewDomain {
  return {
    id: 'drawing',
    route: '/iam-drawingview',
    page: 'IaxDrawingView.html',
    extensions: ['iaxp'],
    toolPrefix: 'iam_drawing',
    describeTool: 'describe_drawing',
    previewId: '@deepseek-ai/iam-drawingview',
    frameTitle: { browse: 'Drawing 2D Browse', edit: 'Drawing 2D Edit' },
    executable: 'IaxDrawing',
    viewRoot,
    drawingQueries: true,
    nativeBinDir: config.nativeBinDir,
    fontsDir: config.fontsDir,
  }
}

/** The 3D PDF domain: `.pdf` pages with interactive PRC overlays. */
export function pdfDomain(
  viewRoot: string,
  config: { nativeBinDir?: string } = {},
): ViewDomain {
  return {
    id: 'pdf',
    route: '/iam-pdfview',
    page: 'IaxPdfView.html',
    extensions: ['pdf'],
    toolPrefix: 'iam_pdf',
    previewId: '@deepseek-ai/iam-pdfview',
    frameTitle: { browse: 'PDF 3D', edit: 'PDF 3D' },
    executable: 'IaxPdf',
    viewRoot,
    nativeBinDir: config.nativeBinDir,
  }
}
