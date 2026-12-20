/**
 * Command-line entry for the app publisher.
 *
 * `dsh app publish` calls {@link runPublishCli}; the publishing itself is
 * `publish()` in publish.ts, which the Harness tool `iam_app_publish` calls
 * directly. The command line lives here so both carriers share one parser.
 */
import { resolve } from 'node:path'
import {
  baseExecutableName,
  listStoredFunctions,
  publish,
  resolvePublishSources,
  type AppBase,
  type FunctionSelection,
  type PublishConfig,
} from './publish.js'

interface ParsedArguments {
  readonly values: Map<string, string>
  readonly flags: Set<string>
}

function parseArguments(argv: readonly string[]): ParsedArguments {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let index = 0; index < argv.length; ++index) {
    const argument = argv[index]
    if (argument === undefined) continue
    if (argument === '--') continue
    if (!argument.startsWith('--')) throw new Error(`unexpected argument: ${argument}`)
    const equals = argument.indexOf('=')
    if (equals >= 0) {
      values.set(argument.slice(2, equals), argument.slice(equals + 1))
      continue
    }
    const key = argument.slice(2)
    if (key === 'zip' || key === 'force' || key === 'help' || key === 'no-installer') {
      flags.add(key)
      continue
    }
    const value = argv[++index]
    if (value === undefined) throw new Error(`--${key} needs a value`)
    values.set(key, value)
  }
  return { values, flags }
}

const HELP = `Publish a standalone native app: the base view executable plus selected published frozen functions.

  dsh app publish --base mining --workspace <dir> --out <path> [options]

The same publisher is the Harness capability \`iam_app_publish\`.

Required
  --base <mining|architecture|civil|drawing>
                            The native executable to publish (IamMining, IaaArchitecture, IacCivil or
                            IaxDrawing).
  --workspace <dir>         The workspace whose .iax/functions private store and output root are used.
  --out <dir>               The output path: on Windows <out>-setup.exe is the only output; with
                            --no-installer the app folder <out> is written (replaced with --force).

Optional
  --python <dir>            A portable Python install to bundle (python.exe, bin/python.exe or bin/python3).
                            Default IAX_APP_PYTHON_DIR or IAM_BRIDGE_PYTHON.
  --functions <a,b>         Frozen function references to publish, in ribbon order: public:<name> or
                            private:<name>. All published functions otherwise.
  --workspaces <a,b>        Additional workspaces whose .iax/functions private stores are searched.
  --builtins <a,b>          Built-in app functions to add (import-document, render-document).
                            They run bundled native tools and need no model or Harness.
  --native-dir <dir>        Native build output. Default IAM_NATIVE_DIR or ../IAX/build/exe/<platform>.
  --bridge <file>           Default IAM_BRIDGE_SCRIPT or packages/iax/iam/algorithm-bridge/python/bridge.py.
  --algorithms <dir>        Directory holding iam_algorithms/. Default IAM_PYTHON_PACKAGE_DIR,
                            the bridge's sibling vendor/, or the IAX build.
  --iam <dir>               Directory holding iam/. Default IAM_MINING_PYTHON_DIR, the bridge's
                            sibling vendor/, or <IAX>/Mining/Host/python.
  --functions-root <dir>    Public frozen-function store. Default IAX_FUNCTIONS_DIR or
                            $DSH_HOME/iax/functions (or ~/.dsh/iax/functions).
  --fonts <dir>             Default IAM_FONTS_DIR / ACAD / <IAX>/Fonts.
  --resource <dir>          Default IAX_RESOURCE or the native directory's resource/.
  --title <text>            Window/app title in iam-app.json.
  --tab <label>             Ribbon tab label. Default 能力.
  --group <label>           One ribbon group with this label instead of domain prefixes.
  --zip                     Also write <out>.zip (needs --no-installer).
  --no-installer            Publish the app folder <out> instead of only <out>-setup.exe
                            (the Windows default; the installer lets the user choose the install folder).
  --makensis <exe>          NSIS compiler for the installer. Default IAM_MAKENSIS, NSISDIR,
                            PATH, a standard NSIS install, or electron-builder's cache.
  --force                   Replace a non-empty output folder.

The Python directory must be portable and must already contain the packages the
functions import (numpy, the IAM bindings' dependencies). Only the platform's own
iam/ and iam_algorithms/ are copied by this command.

The published app runs functions through python/bridge.py directly; it needs no
model endpoint, agent session or Harness installation. The Python runtime must
match the ABI of the bundled iam_algorithms build. Ribbon items default to the
drawn flow glyph; an "icon" key in iam-app.json draws one of the app's own icons
instead.`

function parseBase(value: string | undefined): AppBase {
  if (value === 'drawing' || value === 'mining' || value === 'architecture' || value === 'civil') {
    return value
  }
  throw new Error('--base must be mining, architecture, civil or drawing')
}

function parseFunctionReferences(value: string | undefined): FunctionSelection[] | undefined {
  if (value === undefined) return undefined
  return value.split(',').map(entry => entry.trim()).filter(Boolean).map((entry) => {
    const match = /^(private|public):(.+)$/.exec(entry)
    if (match === null) throw new Error(`--functions: "${entry}" must be public:<name> or private:<name>`)
    return { scope: match[1] as 'private' | 'public', name: match[2] as string }
  })
}

function main(argv: readonly string[], environment: NodeJS.ProcessEnv): void {
  const { values, flags } = parseArguments(argv)
  if (flags.has('help')) {
    console.log(HELP)
    return
  }
  if (values.has('workflows')) {
    throw new Error('--workflows is gone: publish frozen functions first and pass --functions public:<name> or private:<name>')
  }
  const base = parseBase(values.get('base'))
  const workspace = values.get('workspace')
  if (workspace === undefined) throw new Error('--workspace is required')
  const output = values.get('out')
  if (output === undefined) throw new Error('--out is required')

  const nativeDir = values.get('native-dir')
  const bridge = values.get('bridge')
  const algorithms = values.get('algorithms')
  const iam = values.get('iam')
  const fonts = values.get('fonts')
  const resource = values.get('resource')
  const python = values.get('python')
  const makensis = values.get('makensis')
  const publicRoot = values.get('functions-root')
  const configured: PublishConfig = {
    ...(nativeDir === undefined ? {} : { nativeDir }),
    ...(bridge === undefined ? {} : { bridge }),
    ...(algorithms === undefined ? {} : { algorithms }),
    ...(iam === undefined ? {} : { iam }),
    ...(fonts === undefined ? {} : { fonts }),
    ...(resource === undefined ? {} : { resource }),
    ...(python === undefined ? {} : { python: resolve(python) }),
    ...(makensis === undefined ? {} : { makensis: resolve(makensis) }),
    ...(publicRoot === undefined ? {} : { publicRoot: resolve(publicRoot) }),
  }
  const sources = resolvePublishSources(environment, configured)
  const functions = parseFunctionReferences(values.get('functions'))
  const additional = values.get('workspaces')
  const workspaces = [
    resolve(workspace),
    ...(additional === undefined ? [] : additional.split(',').map(entry => resolve(entry.trim())).filter(Boolean)),
  ]
  const builtins = values.get('builtins')
  const title = values.get('title')
  const tabLabel = values.get('tab')
  const groupLabel = values.get('group')
  const selections = functions ?? listStoredFunctions({ publicRoot: sources.publicRoot, workspaces })
    .filter(item => item.publishable)
    .map(item => ({
      scope: item.scope,
      name: item.name,
      ...(item.workspace === undefined ? {} : { workspace: item.workspace }),
    }))
  const result = publish({
    ...sources,
    base,
    workspace: resolve(workspace),
    workspaces,
    functions: selections,
    outputDirectory: output,
    ...(builtins === undefined ? {} : { builtins: builtins.split(',').map(name => name.trim()).filter(Boolean) }),
    ...(title === undefined ? {} : { title }),
    ...(tabLabel === undefined ? {} : { tabLabel }),
    ...(groupLabel === undefined ? {} : { groupLabel }),
    zip: flags.has('zip'),
    ...(flags.has('no-installer') ? { installer: false } : {}),
    force: flags.has('force'),
  })
  console.log(`dsh app publish: ${result.installerPath ?? result.outputDirectory ?? ''}`)
  console.log(`  executable: ${baseExecutableName(base)}`)
  console.log(`  functions: ${result.functions.map(fn => fn.name).join(', ') || 'none'}`)
  if (result.builtins !== undefined) console.log(`  builtins: ${result.builtins.join(', ')}`)
  if (result.configPath !== undefined) console.log(`  config: ${result.configPath}`)
  if (result.zipPath !== undefined) console.log(`  zip: ${result.zipPath}`)
  if (result.installerPath !== undefined) console.log(`  installer: ${result.installerPath}`)
}

/**
 * Run the publisher command line.
 * @param argv - arguments after the command name.
 * @param environment - deployment variables (`IAM_*`) the sources resolve from.
 * @returns 0 for a publish or `--help`; 1 for a refusal or a failed call.
 */
export function runPublishCli(argv: readonly string[], environment: NodeJS.ProcessEnv = process.env): number {
  try {
    main(argv, environment)
    return 0
  }
  catch (error) {
    console.error(`dsh app publish: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
