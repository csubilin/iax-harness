/** Form value conversion between the dialog's string inputs and run arguments. */
import type { FrozenFunctionInputs, FrozenFunctionItem, FrozenFunctionInputDeclaration } from './types'

/**
 * How many form columns fit a function's declared input count.
 * @param count - total required and optional inputs.
 * @returns 1, 2, or 3 columns; wider dialogs start at five inputs.
 */
export function columnsFor(count: number): 1 | 2 | 3 {
  if (count > 9) return 3
  if (count > 4) return 2
  return 1
}

const DIRECTORY_NAME = /(?:^|[_-])(?:dir|directory|folder|root|workspace)(?:$|[_-])|(?:dir|directory|folder|root|workspace)$/i
const DIRECTORY_TEXT = /目录|文件夹|\b(?:directory|folder)\b/i
const FILE_TEXT = /文件|\bfile\b|\.(?:iamh?|json|png|jpe?g|pdf|docx?|xlsx?|txt|csv|dxf|dwg|ifc|iaa|iaah|iac|iach|iaxp|3dm|dmf|dmg|blk|str)\b/i

/**
 * Which host picker suits a path input. The declaration carries no explicit
 * type, so directory cues in the name or description choose the folder picker
 * and everything else stays on the file picker; the two never appear together.
 * @param declaration - the path input declaration.
 * @returns the single picker kind the dialog renders for this input.
 */
export function pathPickerKind(
  declaration: Pick<FrozenFunctionInputDeclaration, 'name'> & { readonly means?: string },
): 'file' | 'directory' {
  if (DIRECTORY_NAME.test(declaration.name)) return 'directory'
  const text = declaration.means ?? ''
  return DIRECTORY_TEXT.test(text) && !FILE_TEXT.test(text) ? 'directory' : 'file'
}

/** Render one frozen/default value as the text the dialog field starts with. */
export function stringifyValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return value.map(item => String(item)).join(', ')
  if (value === null || value === undefined) return ''
  return String(value)
}

/**
 * A short caption for a function name: the last word of an ASCII label, or the
 * last two glyphs of a CJK title (the head noun), matching the native ribbon.
 * The full title stays in the tooltip and accessible name.
 * @param label - full function title.
 * @returns simplified caption for compact surfaces.
 */
export function simplifiedCaption(label: string): string {
  const text = label.trimEnd()
  if (text === '') return ''
  const glyphs = [...text]
  if (glyphs.every(glyph => glyph.charCodeAt(0) < 0x80)) {
    const cut = Math.max(text.lastIndexOf(' '), text.lastIndexOf('-'), text.lastIndexOf('_'), text.lastIndexOf('/'))
    return cut >= 0 && cut + 1 < text.length ? text.slice(cut + 1) : text
  }
  return glyphs.length <= 3 ? text : glyphs.slice(-2).join('')
}

/**
 * The initial text for every declared input: frozen values, manifest defaults
 * and manifest suggestions are prefilled. A required boolean with no declared
 * value starts unchecked (false) rather than missing.
 * @param item - the frozen function being invoked.
 * @returns field name to initial text.
 */
export function initialValues(item: FrozenFunctionItem): Record<string, string> {
  const frozen = item.frozenParameters ?? {}
  return Object.fromEntries([...item.inputs.required, ...item.inputs.optional].map((declaration) => {
    let value: unknown
    if (Object.hasOwn(frozen, declaration.name)) value = frozen[declaration.name]
    else if (declaration.default !== undefined) value = declaration.default
    else if (declaration.suggested !== undefined) value = declaration.suggested
    if ((value === undefined || value === null) && declaration.required === true && declaration.kind === 'boolean') {
      value = false
    }
    return [declaration.name, stringifyValue(value)]
  }))
}

export type IssueReason = 'required' | 'number' | 'choice' | 'list' | 'boolean'

export interface FieldIssue {
  readonly name: string
  readonly reason: IssueReason
}

function checkDeclaration(
  declaration: FrozenFunctionInputDeclaration,
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: IssueReason } {
  switch (declaration.kind) {
    case 'boolean':
      if (raw !== 'true' && raw !== 'false') return { ok: false, reason: 'boolean' }
      return { ok: true, value: raw === 'true' }
    case 'number': {
      const value = Number(raw)
      return Number.isFinite(value) ? { ok: true, value } : { ok: false, reason: 'number' }
    }
    case 'list': {
      const list = raw.split(',').map(item => item.trim()).filter(Boolean)
      if (list.length === 0) return { ok: false, reason: 'list' }
      const choices = declaration.choices
      if (choices !== undefined && choices.length > 0 && list.some(item => !choices.includes(item))) {
        return { ok: false, reason: 'choice' }
      }
      return { ok: true, value: list }
    }
    case 'enum': {
      const choices = declaration.choices
      if (choices !== undefined && choices.length > 0 && !choices.includes(raw)) {
        return { ok: false, reason: 'choice' }
      }
      return { ok: true, value: raw }
    }
    default:
      return { ok: true, value: raw }
  }
}

/**
 * Turn dialog fields into run arguments, reporting every missing or invalid field.
 * @param inputs - the function's declared inputs.
 * @param values - the dialog's current field texts.
 * @param frozen - original typed values retained while their fields are unchanged.
 * @returns arguments to POST and any field issues.
 */
export function buildArguments(
  inputs: FrozenFunctionInputs,
  values: Record<string, string>,
  frozen: Record<string, unknown> = {},
): { arguments: Record<string, unknown>; issues: FieldIssue[] } {
  const entries: [string, unknown][] = []
  const issues: FieldIssue[] = []
  for (const declaration of [...inputs.required, ...inputs.optional]) {
    const raw = Object.hasOwn(values, declaration.name) ? values[declaration.name] ?? '' : ''
    if (Object.hasOwn(frozen, declaration.name) && raw === stringifyValue(frozen[declaration.name])) {
      entries.push([declaration.name, frozen[declaration.name]])
      continue
    }
    if (raw.trim() === '') {
      if (declaration.required === true) issues.push({ name: declaration.name, reason: 'required' })
      continue
    }
    const checked = checkDeclaration(declaration, raw)
    if (!checked.ok) issues.push({ name: declaration.name, reason: checked.reason })
    else entries.push([declaration.name, checked.value])
  }
  return { arguments: Object.fromEntries(entries), issues }
}
