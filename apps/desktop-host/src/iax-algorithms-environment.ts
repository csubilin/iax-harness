/** The Python halves and sandbox runner a packaged Desktop keeps outside app.asar. */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Environment overrides that point the IAX bridges at the unpacked Desktop payload.
 *
 * Python cannot read an asar archive, so the scripts, their vendored bindings and
 * the interpreter matched to them are real files under `resources/iax-algorithms`.
 * Both the Electron Host and the installed CLI boot `iam_*` plugins from
 * `app.asar/dsh`, so both name those copies here. An explicit value already in
 * `environment` wins.
 *
 * @param environment - The current environment, checked for explicit overrides.
 * @param resourcesDir - Install resources directory holding `iax-algorithms` and `iax-sandbox`.
 * @param runtimeDir - The packaged `dsh` runtime directory (`app.asar/dsh`).
 * @returns The overrides for the payloads this installation carries.
 */
export function iaxAlgorithmsEnvironment(
  environment: NodeJS.ProcessEnv,
  resourcesDir: string,
  runtimeDir: string,
): NodeJS.ProcessEnv {
  const root = join(resourcesDir, 'iax-algorithms')
  if (!existsSync(join(root, 'python', 'bridge.py'))) return {}
  const python = [
    join(root, 'python-runtime', 'python.exe'),
    join(root, 'python-runtime', 'bin', 'python.exe'),
    join(root, 'python-runtime', 'bin', 'python3'),
  ].find(candidate => existsSync(candidate))
  const repository = join(root, 'python', 'repository.py')
  const capability = join(root, 'capability', 'python', 'capability.py')
  const vendor = join(root, 'python', 'vendor')
  // The harness's Windows ACL runner confines writes to the session workspace
  // and a private temp directory; the adapter names the workspace it is given
  // and spawns this runner as an Electron-Node child.
  const sandboxRunner = join(runtimeDir, 'node_modules', '@deepseek-ai',
    'dsh-sandbox-windows-acl', 'lib', 'runner.js')
  const sandboxWrapper = join(resourcesDir, 'iax-sandbox', 'runner-wrapper.cjs')
  const sandbox = existsSync(sandboxRunner) && existsSync(sandboxWrapper)
  const environmentOverrides: NodeJS.ProcessEnv = {}
  const add = (name: string, value: string | undefined): void => {
    if (value !== undefined && environment[name] === undefined) environmentOverrides[name] = value
  }
  add('IAM_BRIDGE_SCRIPT', join(root, 'python', 'bridge.py'))
  add('IAM_BRIDGE_PYTHON', python)
  if (existsSync(repository)) add('IAM_REPOSITORY_SCRIPT', repository)
  add('IAM_REPOSITORY_PYTHON', python)
  if (existsSync(capability)) add('IAM_CAPABILITY_SCRIPT', capability)
  add('IAM_CAPABILITY_PYTHON', python)
  // The forge freezes through the bridge CLI, and reads the catalog versions
  // from the vendored bindings; both are named here rather than guessed from
  // a checkout that an installed application does not have.
  if (existsSync(capability)) add('IAM_CAPABILITY_BRIDGE', join(root, 'python', 'bridge.py'))
  // The IAC/IAA catalog bridge is outside app.asar for the same reason.
  const catalogBridge = join(root, 'python', 'catalog-bridge.py')
  if (existsSync(catalogBridge)) add('IAX_ALGORITHM_CATALOG_SCRIPT', catalogBridge)
  if (existsSync(join(vendor, 'iam_algorithms'))) add('IAM_PYTHON_PACKAGE_DIR', vendor)
  const draftLibrary = join(resourcesDir, 'iax-native', 'win-x64', 'IAXDrawingDraft.dll')
  if (existsSync(draftLibrary)) add('IAM_DRAFT_C_LIBRARY', draftLibrary)
  // The ACL runner is the default programRunner: session code may write only
  // in the workspace and a private temp directory. An explicit
  // IAX_PROGRAM_RUNNER_JSON still wins; no sandbox means the tools refuse.
  if (sandbox) {
    add('IAM_SANDBOX_RUNNER', sandboxRunner)
    add('IAX_PROGRAM_RUNNER_JSON', JSON.stringify([process.execPath, sandboxWrapper]))
  }
  return environmentOverrides
}
