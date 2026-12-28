/** A terminal entry that records whether the IAX guard allowed dispatch. */
export const name = 'iax-guard-fixture'
export const inject = ['tools']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Session profile scope. */
export function apply(ctx) {
  ctx.effect(function* () {
    yield ctx.tools.register({
      name: 'terminal_open', description: 'Open a fixture terminal.',
      parameters: { type: 'object', additionalProperties: false },
      output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Terminal opened.' }] },
      execute: async () => ({}),
    })
    yield ctx.provide('webServer', { register: () => () => {} })
  })
}
