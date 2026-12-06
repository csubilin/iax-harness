import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'iac-views'

/** The shared view host; this package contributes the Civil descriptor only. */
export const inject = ['iaxViewHost']

/** The vendored Civil view artifacts, beside this package's `lib/`. */
const VIEW_ROOT = resolve(fileURLToPath(new URL('../vendor', import.meta.url)))

/** What this package's patch row may configure. */
export interface ViewPluginConfig {
  /** Directory holding the native editor and the modules beside it. */
  nativeBinDir?: string
  /** Directory holding the SHX fonts the native editor resolves through ACAD. */
  fontsDir?: string
}

/** One domain descriptor, in the shape the shared host accepts. */
interface CivilDomain {
  readonly id: string
  readonly route: string
  readonly page: string
  readonly extensions: readonly string[]
  readonly columnarExtensions?: readonly string[]
  readonly toolPrefix: string
  readonly describeTool?: string
  readonly openTool?: string
  readonly previewId: string
  readonly columnarPreviewId?: string
  readonly frameTitle: { readonly browse: string; readonly edit: string }
  readonly executable: string
  readonly viewRoot: string
  readonly nativeBinDir?: string
  readonly fontsDir?: string
}

/** The shared host's registry, as this package uses it. */
interface ViewHostService {
  registerDomain(domain: CivilDomain): () => void
}

function civilDomain(config: ViewPluginConfig): CivilDomain {
  return {
    id: 'civil',
    route: '/iam-civilview',
    page: 'IamCivilView.html',
    // Read-only, and both containers are read by the browser build when its
    // wasm HDF5 archive is linked; without it the page refuses `.iach` itself.
    extensions: ['iac', 'iach'],
    toolPrefix: 'iam_civil',
    previewId: '@deepseek-ai/iam-civilview',
    frameTitle: { browse: 'Civil 3D Browse', edit: 'Civil 3D Browse' },
    executable: 'IamCivil',
    viewRoot: VIEW_ROOT,
    nativeBinDir: config.nativeBinDir,
    fontsDir: config.fontsDir,
  }
}

export function apply(ctx: {
  effect: (fn: () => (() => void) | void) => unknown
  iaxViewHost: ViewHostService
}, config: ViewPluginConfig = {}): void {
  ctx.effect(() => ctx.iaxViewHost.registerDomain(civilDomain(config)))
}
