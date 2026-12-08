import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'iaa-views'

/** The shared view host; this package contributes the Architecture descriptor only. */
export const inject = ['iaxViewHost']

/** The vendored Architecture view artifacts, beside this package's `lib/`. */
const VIEW_ROOT = resolve(fileURLToPath(new URL('../vendor', import.meta.url)))

/** What this package's patch row may configure. */
export interface ViewPluginConfig {
  /** Directory holding the native editor and the modules beside it. */
  nativeBinDir?: string
  /** Directory holding the SHX fonts the native editor resolves through ACAD. */
  fontsDir?: string
}

/** One domain descriptor, in the shape the shared host accepts. */
interface ArchitectureDomain {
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
  registerDomain(domain: ArchitectureDomain): () => void
}

function architectureDomain(config: ViewPluginConfig): ArchitectureDomain {
  return {
    id: 'architecture',
    route: '/iaa-architectureview',
    page: 'IaaArchitectureView.html',
    // Read-only. The browser build accepts .iaah only when its wasm HDF5
    // archive was linked; without it the page refuses .iaah itself.
    extensions: ['iaa', 'iaah'],
    toolPrefix: 'iaa_architecture',
    previewId: '@deepseek-ai/iaa-architectureview',
    frameTitle: { browse: 'Architecture 3D Browse', edit: 'Architecture 3D Browse' },
    executable: 'IaaArchitecture',
    viewRoot: VIEW_ROOT,
    nativeBinDir: config.nativeBinDir,
    fontsDir: config.fontsDir,
  }
}

export function apply(ctx: {
  effect: (fn: () => (() => void) | void) => unknown
  iaxViewHost: ViewHostService
}, config: ViewPluginConfig = {}): void {
  ctx.effect(() => ctx.iaxViewHost.registerDomain(architectureDomain(config)))
}
