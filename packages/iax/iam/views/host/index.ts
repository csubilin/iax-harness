import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'iam-views'

/** The shared view host; this package contributes the Mining descriptor only. */
export const inject = ['iaxViewHost']

/** The vendored Mining view artifacts, beside this package's `lib/`. */
const VIEW_ROOT = resolve(fileURLToPath(new URL('../vendor', import.meta.url)))

/** What this package's patch row may configure. */
export interface ViewPluginConfig {
  /** Directory holding the native editor and the modules beside it. */
  nativeBinDir?: string
  /** Directory holding the SHX fonts the native editor resolves through ACAD. */
  fontsDir?: string
}

/** One domain descriptor, in the shape the shared host accepts. */
interface MiningDomain {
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
  registerDomain(domain: MiningDomain): () => void
}

function miningDomain(config: ViewPluginConfig): MiningDomain {
  return {
    id: 'mining',
    route: '/iam-miningview',
    page: 'IamMiningView.html',
    // `.iamh` is in the list even though the WebAssembly build cannot read it:
    // the browser half splits it into its own `renderer` preview, so opening one
    // reads nothing and offers the native editor immediately instead of waiting
    // on a read that cannot produce a picture.
    extensions: ['iam', 'iamh'],
    columnarExtensions: ['iamh'],
    toolPrefix: 'iam_mining',
    describeTool: 'iam_mine_describe',
    openTool: 'iam_mining_show',
    previewId: '@deepseek-ai/iam-miningview',
    columnarPreviewId: '@deepseek-ai/iam-miningview-columnar',
    frameTitle: { browse: 'Mining 3D Browse', edit: 'Mining 3D Edit' },
    executable: 'IamMining',
    viewRoot: VIEW_ROOT,
    nativeBinDir: config.nativeBinDir,
    fontsDir: config.fontsDir,
  }
}

export function apply(ctx: {
  effect: (fn: () => (() => void) | void) => unknown
  iaxViewHost: ViewHostService
}, config: ViewPluginConfig = {}): void {
  ctx.effect(() => ctx.iaxViewHost.registerDomain(miningDomain(config)))
}
