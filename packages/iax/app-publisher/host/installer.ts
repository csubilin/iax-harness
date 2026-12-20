/**
 * Windows installer generation for a published app.
 *
 * The installer is an NSIS script compiled with makensis: it copies the
 * published folder, writes shortcuts and an uninstall entry, and registers the
 * file types the bundled viewers open.  Each viewer's association icon comes
 * from the executable itself (`"<path>",0`), so every viewer shows its own icon.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** One set of file types opened by one published viewer executable. */
export interface InstallerAssociation {
  readonly executable: string
  readonly progId: string
  readonly label: string
  readonly extensions: readonly string[]
}

/** The published viewers and the document extensions each one opens. */
const VIEWER_ASSOCIATIONS: readonly {
  readonly executable: string
  readonly progIdSuffix: string
  readonly label: string
  readonly extensions: readonly string[]
}[] = [
  { executable: 'IamMining.exe', progIdSuffix: 'IamMining', label: 'IAX Mining Project', extensions: ['.iam', '.iamh'] },
  { executable: 'IaxDrawing.exe', progIdSuffix: 'IaxDrawing', label: 'IAX Drawing', extensions: ['.iaxp'] },
  { executable: 'IaaArchitecture.exe', progIdSuffix: 'IaaArchitecture', label: 'IAX Architecture Project', extensions: ['.iaa', '.iaah'] },
  { executable: 'IacCivil.exe', progIdSuffix: 'IacCivil', label: 'IAX Civil Project', extensions: ['.iac', '.iach'] },
]

/**
 * The file associations a published app installer registers.
 * @param appId - Stable identifier for this published app; ProgIDs include it so two apps do not overwrite each other.
 * @param shippedExecutables - The viewer executables the app ships; all viewers when omitted.
 * @returns One association per bundled viewer executable.
 */
export function appInstallerAssociations(appId: string, shippedExecutables?: readonly string[]): InstallerAssociation[] {
  return VIEWER_ASSOCIATIONS
    .filter(viewer => shippedExecutables === undefined || shippedExecutables.includes(viewer.executable))
    .map(viewer => ({
      executable: viewer.executable,
      progId: `${appId}.${viewer.progIdSuffix}`,
      label: viewer.label,
      extensions: viewer.extensions,
    }))
}

/** Inputs for the NSIS script, after the published folder has been assembled. */
export interface InstallerSpec {
  readonly title: string
  readonly directoryName: string
  readonly appId: string
  readonly baseExecutable: string
  readonly associations: readonly InstallerAssociation[]
  /** Folder copied by the installer; an absolute path on the build machine. */
  readonly payloadDirectory: string
  /** Absolute path of the compiled installer executable. */
  readonly installerPath: string
  /** Test override for the registry roots; production uses Software\Classes and the per-app uninstall key. */
  readonly classesKey?: string
  readonly uninstallKey?: string
}

/** The display title, folder name and registry identifier for one published app. */
export function installerIdentity(title: string, outputDirectory: string): { title: string; directoryName: string; appId: string } {
  const display = title.replace(/[\r\n]+/g, ' ').trim() || 'App'
  const directoryName = display.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/[. ]+$/g, '').trim() || 'App'
  const slug = basename(outputDirectory)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 24) || 'app'
  const digest = createHash('sha256').update(outputDirectory).digest('hex').slice(0, 8)
  return { title: display, directoryName, appId: `AppPublisher.${slug}.${digest}` }
}

/** Escape text for an NSIS string or directive; `$` starts an NSIS variable. */
function nsisText(value: string): string {
  return value.split('$').join('$$')
}

/** Double-quoted NSIS string with `$` and quotes escaped. */
function nsis(value: string): string {
  return `"${nsisText(value).split('"').join('$\\"')}"`
}

function associationInstallBlock(association: InstallerAssociation, classesKey: string): string {
  const progId = `${classesKey}\\${association.progId}`
  const lines = [
    `  WriteRegStr HKCU "${progId}" "" ${nsis(association.label)}`,
    `  WriteRegStr HKCU "${progId}\\DefaultIcon" "" '"$INSTDIR\\${association.executable}",0'`,
    `  WriteRegStr HKCU "${progId}\\shell\\open\\command" "" '"$INSTDIR\\${association.executable}" "%1"'`,
  ]
  for (const extension of association.extensions) {
    lines.push(
      `  WriteRegStr HKCU "${classesKey}\\${extension}" "" "${association.progId}"`,
      `  WriteRegNone HKCU "${classesKey}\\${extension}\\OpenWithProgids" "${association.progId}"`,
    )
  }
  return lines.join('\n')
}

function associationUninstallBlock(association: InstallerAssociation, classesKey: string): string {
  const progId = `${classesKey}\\${association.progId}`
  const lines = [
    `  ReadRegStr $0 HKCU "${progId}\\shell\\open\\command" ""`,
    `  \${If} $0 == '"$INSTDIR\\${association.executable}" "%1"'`,
  ]
  for (const extension of association.extensions) {
    lines.push(
      `    ReadRegStr $1 HKCU "${classesKey}\\${extension}" ""`,
      `    \${If} $1 == "${association.progId}"`,
      `      DeleteRegValue HKCU "${classesKey}\\${extension}" ""`,
      '    ${EndIf}',
      `    DeleteRegValue HKCU "${classesKey}\\${extension}\\OpenWithProgids" "${association.progId}"`,
      `    DeleteRegKey /ifempty HKCU "${classesKey}\\${extension}\\OpenWithProgids"`,
      `    DeleteRegKey /ifempty HKCU "${classesKey}\\${extension}"`,
    )
  }
  lines.push(
    `    DeleteRegKey HKCU "${progId}"`,
    '  ${EndIf}',
  )
  return lines.join('\n')
}

/**
 * Build the NSIS installer script for one published app.
 *
 * Installation is per-user (`$LOCALAPPDATA\Programs\<title>`): no elevation is
 * requested, and registry entries stay under HKCU.  The uninstaller removes an
 * association only when its command still points into this installation.
 * @param spec - Published app title, viewer associations, payload folder and output path.
 * @returns UTF-8 NSIS source, without a byte-order mark.
 */
export function buildInstallerScript(spec: InstallerSpec): string {
  const classesKey = spec.classesKey ?? 'Software\\Classes'
  const uninstallKey = spec.uninstallKey
    ?? `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${spec.appId}`
  const title = nsis(spec.title)
  const directoryName = nsisText(spec.directoryName)
  const installAssociations = spec.associations
    .map(association => associationInstallBlock(association, classesKey)).join('\n')
  const uninstallAssociations = spec.associations
    .map(association => associationUninstallBlock(association, classesKey)).join('\n')

  return `; Generated by @deepseek-ai/iax-app-publisher.
Unicode true
RequestExecutionLevel user
ManifestDPIAware true

!include "MUI2.nsh"
!include "LogicLib.nsh"

Name ${title}
OutFile ${nsis(spec.installerPath)}
InstallDir "$LOCALAPPDATA\\Programs\\${directoryName}"
InstallDirRegKey HKCU "${uninstallKey}" "InstallLocation"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\\${spec.baseExecutable}"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  SetShellVarContext current
  ; No NSIS plugins: any plugin call extracts a DLL into %TEMP%, which fails on
  ; locked-down temp folders before the wizard can even start.
  ReadRegStr $0 HKCU "Control Panel\\International" "LocaleName"
  StrCpy $1 $0 2
  \${If} $1 == "zh"
    StrCpy $LANGUAGE \${LANG_SIMPCHINESE}
  \${EndIf}
FunctionEnd

Function un.onInit
  SetShellVarContext current
  ReadRegStr $0 HKCU "${uninstallKey}" "InstallLocation"
  \${If} $0 != ""
    StrCpy $INSTDIR $0
  \${EndIf}
FunctionEnd

Section "Install"
  SetShellVarContext current
  ; A reinstall must not leave workflows from an older publication beside the
  ; new ones: publish.json lists only the current selection and the runtime
  ; rejects unlisted workflows.
  RMDir /r "$INSTDIR\\workflows"
  SetOutPath "$INSTDIR"
  File /r ${nsis(`${spec.payloadDirectory}\\*`)}
  WriteUninstaller "$INSTDIR\\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\\${directoryName}"
  CreateShortCut "$SMPROGRAMS\\${directoryName}\\${directoryName}.lnk" "$INSTDIR\\${spec.baseExecutable}" "" "$INSTDIR\\${spec.baseExecutable}" 0
  CreateShortCut "$DESKTOP\\${directoryName}.lnk" "$INSTDIR\\${spec.baseExecutable}" "" "$INSTDIR\\${spec.baseExecutable}" 0
  CreateShortCut "$SMPROGRAMS\\${directoryName}\\Uninstall ${directoryName}.lnk" "$INSTDIR\\Uninstall.exe"
  WriteRegStr HKCU "${uninstallKey}" "DisplayName" ${title}
  WriteRegStr HKCU "${uninstallKey}" "DisplayIcon" '"$INSTDIR\\${spec.baseExecutable}",0'
  WriteRegStr HKCU "${uninstallKey}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${uninstallKey}" "UninstallString" '"$INSTDIR\\Uninstall.exe"'
  WriteRegStr HKCU "${uninstallKey}" "QuietUninstallString" '"$INSTDIR\\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${uninstallKey}" "NoModify" 1
  WriteRegDWORD HKCU "${uninstallKey}" "NoRepair" 1
${installAssociations}
SectionEnd

Section "Uninstall"
  SetShellVarContext current
${uninstallAssociations}
  Delete "$DESKTOP\\${directoryName}.lnk"
  Delete "$SMPROGRAMS\\${directoryName}\\${directoryName}.lnk"
  Delete "$SMPROGRAMS\\${directoryName}\\Uninstall ${directoryName}.lnk"
  RMDir "$SMPROGRAMS\\${directoryName}"
  DeleteRegKey HKCU "${uninstallKey}"
  RMDir /r "$INSTDIR"
SectionEnd
`
}

/**
 * Locate the NSIS compiler for this deployment.
 *
 * Explicit configuration wins; otherwise NSISDIR, PATH, a standard NSIS
 * install, and electron-builder's downloaded compiler cache are searched in
 * that order.
 * @param environment - Deployment environment.
 * @param configured - Explicit `config.makensis` path.
 * @returns Path to makensis.exe, or undefined when none is available.
 */
export function findMakeNsis(environment: NodeJS.ProcessEnv, configured?: string): string | undefined {
  for (const candidate of [configured, environment.IAM_MAKENSIS]) {
    if (candidate !== undefined && candidate !== '') {
      if (existsSync(candidate)) return candidate
      throw new Error(`configured NSIS compiler is missing: ${candidate}`)
    }
  }
  const exe = process.platform === 'win32' ? 'makensis.exe' : 'makensis'
  for (const candidate of [
    environment.NSISDIR === undefined ? undefined : join(environment.NSISDIR, 'Bin', exe),
    environment.NSISDIR === undefined ? undefined : join(environment.NSISDIR, exe),
  ]) {
    if (candidate !== undefined && existsSync(candidate)) return candidate
  }
  const pathValue = environment.PATH ?? environment.Path ?? environment.path ?? ''
  for (const directory of pathValue.split(';')) {
    if (directory.trim() === '') continue
    const candidate = join(directory.trim().replace(/^"|"$/g, ''), exe)
    if (existsSync(candidate)) return candidate
  }
  for (const root of [environment['ProgramFiles(x86)'], environment.ProgramFiles]) {
    if (root === undefined) continue
    const candidate = join(root, 'NSIS', exe)
    if (existsSync(candidate)) return candidate
  }
  const local = environment.LOCALAPPDATA
  if (local !== undefined) {
    const cache = join(local, 'electron-builder', 'Cache')
    if (existsSync(cache)) {
      for (const entry of readdirSync(cache, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.toLowerCase().startsWith('nsis')) continue
        const found = findFile(join(cache, entry.name), 'makensis.exe', 3)
        if (found !== undefined) return found
      }
    }
  }
  return undefined
}

function findFile(root: string, name: string, depth: number): string | undefined {
  if (depth < 0 || !existsSync(root)) return undefined
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isFile() && entry.name.toLowerCase() === name) return path
    if (entry.isDirectory()) {
      const found = findFile(path, name, depth - 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** The NSIS root directory for a compiler binary, when its support files are beside it. */
function nsisDirectory(makensis: string, environment: NodeJS.ProcessEnv): string | undefined {
  for (const candidate of [dirname(dirname(makensis)), dirname(makensis)]) {
    if (existsSync(join(candidate, 'Include')) && existsSync(join(candidate, 'Stubs'))) return candidate
  }
  return environment.NSISDIR !== undefined && existsSync(join(environment.NSISDIR, 'Include'))
    ? environment.NSISDIR
    : undefined
}

/** Current Windows account in DOMAIN\user form for icacls, or undefined. */
function windowsPrincipal(): string | undefined {
  const domain = process.env.USERDOMAIN
  const user = process.env.USERNAME
  if (domain !== undefined && domain !== '' && user !== undefined && user !== '') {
    return `${domain}\\${user}`
  }
  const result = spawnSync('whoami.exe', [], { encoding: 'utf8', windowsHide: true })
  const name = result.status === 0 ? (result.stdout ?? '').trim() : ''
  return name === '' ? undefined : name
}

/**
 * Raise one compiled installer from Low to Medium integrity.
 *
 * Files created inside a DSH workspace inherit the workspace's standing Low
 * mandatory label. Windows launches such an executable at Low integrity, where
 * NSIS cannot create its startup temp file and exits with the misleading
 * "Error writing temporary file. Make sure your temp folder is valid." dialog.
 * Ordinary directories produce a Medium label already, so this is a no-op
 * unless the listing reports Low.
 */
function raiseInstallerIntegrity(file: string): void {
  if (process.platform !== 'win32') return
  const icacls = (args: string[]) => spawnSync('icacls.exe', args, {
    encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024,
  })
  const listed = icacls([file])
  if (listed.status !== 0) return
  const listing = `${listed.stdout ?? ''}\n${listed.stderr ?? ''}`
  if (!/Low Mandatory Level|S-1-16-4096/i.test(listing)) return
  const principal = windowsPrincipal()
  if (principal !== undefined) icacls([file, '/grant', `${principal}:(F)`])
  const raised = icacls([file, '/setintegritylevel', 'Medium'])
  if (raised.status !== 0) {
    const detail = `${raised.stdout ?? ''}${raised.stderr ?? ''}`.trim()
    throw new Error(
      `could not raise the installer integrity level for ${file}: `
      + (detail === '' ? `icacls exited ${String(raised.status)}` : detail),
    )
  }
}

/**
 * Compile one installer script with the NSIS compiler.
 * @param spec - Installer description, including the final compiled executable path.
 * @param makensis - Path to makensis.exe.
 * @param environment - Deployment environment, used for NSISDIR when not beside the binary.
 */
export function compileInstaller(
  spec: InstallerSpec,
  makensis: string,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const scriptDirectory = mkdtempSync(join(tmpdir(), 'iap-installer-'))
  const scriptPath = join(scriptDirectory, 'installer.nsi')
  // NSIS reads a BOM-prefixed script as UTF-8; without it non-ASCII titles decode in the system code page.
  writeFileSync(scriptPath, `\uFEFF${buildInstallerScript(spec)}`, 'utf8')
  try {
    const nsisDir = nsisDirectory(makensis, environment)
    const result = spawnSync(makensis, ['/V2', scriptPath], {
      encoding: 'utf8',
      env: { ...environment, ...(nsisDir === undefined ? {} : { NSISDIR: nsisDir }) },
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    if (result.error !== undefined) {
      throw new Error(`could not start the NSIS compiler at ${makensis}: ${result.error.message}`)
    }
    if (result.status !== 0) {
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
      throw new Error(`NSIS compiler failed (${String(result.status)}) for ${spec.installerPath}:\n${output}`)
    }
    raiseInstallerIntegrity(spec.installerPath)
  }
  finally {
    rmSync(scriptDirectory, { recursive: true, force: true })
  }
}
