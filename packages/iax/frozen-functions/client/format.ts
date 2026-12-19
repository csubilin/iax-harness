/** Form value conversion between the dialog's string inputs and run arguments. */
import type { FrozenFunctionInputs, FrozenFunctionItem, FrozenFunctionInputDeclaration } from './types'

/** Render one frozen/default value as the text the dialog field starts with. */
export function stringifyValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return value.map(item => String(item)).join(', ')
  if (value === null || value === undefined) return ''
  return String(value)
}

/**
 * The initial text for every declared input: frozen values and manifest
 * defaults are prefilled; nothing else gets a guessed value.
 * @param item - the frozen function being invoked.
 * @returns field name to initial text.
 */
export function initialValues(item: FrozenFunctionItem): Record<string, string> {
  const frozen = item.frozenParameters ?? {}
  return Object.fromEntries([...item.inputs.required, ...item.inputs.optional].map((declaration) => {
    const value = Object.hasOwn(frozen, declaration.name) ? frozen[declaration.name] : declaration.default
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
