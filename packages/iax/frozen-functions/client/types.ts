/** Browser-side view of one function's wire record. */
import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface FrozenFunctionInputDeclaration {
  readonly name: string
  readonly kind: string
  readonly means?: string
  readonly choices?: readonly string[]
  readonly why_not_inferred?: string
  readonly note?: string
  readonly refused_when?: string
  readonly default?: unknown
  readonly suggested?: unknown
  readonly required?: boolean
}

export interface FrozenFunctionInputs {
  readonly required: readonly FrozenFunctionInputDeclaration[]
  readonly optional: readonly FrozenFunctionInputDeclaration[]
}

export interface FrozenFunctionOffline {
  readonly aiFree: boolean
  readonly offlineCapable?: boolean
  readonly defectsWithoutLlm?: readonly string[]
  readonly manualInputs?: readonly string[]
}

export interface FrozenFunctionItem {
  readonly id: string
  readonly name: string
  readonly scope: 'private' | 'public'
  readonly title: string
  readonly answers: string
  readonly iconSvg: string
  readonly inputs: FrozenFunctionInputs
  readonly frozenParameters?: Record<string, unknown>
  readonly offline?: FrozenFunctionOffline
  readonly version?: string | null
  readonly publishedAt?: string | null
}

export interface FrozenFunctionRuntime {
  readonly aiAvailable: boolean
  readonly mode: 'ai' | 'offline'
  readonly aiReason?: string
  readonly unavailableCapabilities?: readonly string[]
}

export interface FrozenFunctionListResponse {
  readonly functions: readonly FrozenFunctionItem[]
  readonly warnings?: readonly string[]
}

/** One file produced by a completed run, resolved on the Host for opening. */
export interface FrozenFunctionOutputFile {
  readonly path: string
  readonly relative?: string
  readonly role?: string
}

/** One completed run result shown in the result notice above the composer. */
export interface FrozenFunctionResultNotice {
  readonly workspace?: string
  readonly title: string
  readonly summary: string
  readonly text: string
  readonly iconSvg: string
  readonly files: readonly FrozenFunctionOutputFile[]
}

export type Translate = PropsLocale<'iaxFrozenFunctions'>['t']

export type AssistantDraftActions = Pick<InputActions, 'captureInsertion' | 'insertText'>
