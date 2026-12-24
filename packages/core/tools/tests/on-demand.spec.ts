/** On-demand tool disclosure: held tools load into one Agent's declarations through `load_tools`. */
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as NativeRoot from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { type SessionId } from '@deepseek-ai/dsh-session'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function mount(onDemand?: string[]): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, onDemand === undefined ? undefined : { onDemand })
  await ctx.plugin(NativeRoot)
  return ctx
}

async function agentScope(ctx: Context, id: string): Promise<{ scope: Scope; agent: Agent }> {
  const agent = { id: brandString<SessionId>(id) } as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) }, { inject: ['tools', 'systemPrompt'] }))
  return { scope, agent }
}

function tool(name: string, description = `tool ${name}`, guidance?: { order: 'TOOL_READ'; text: string }): ToolDefinition {
  return defineTool({
    name,
    description,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => Promise.resolve(name),
    ...guidance === undefined ? {} : { guidance: guidance },
  })
}

function load(ctx: Context, agent: Agent | undefined, tools: string[]) {
  return executeToolFixture(ctx, {
    name: 'load_tools', arguments: { tools }, callId: ToolCallId('load'), signal: new AbortController().signal,
    ...agent === undefined ? {} : { agent },
  })
}

describe('on-demand tools', () => {
  it('holds configured tools from declarations and lists them in the load_tools catalog', async () => {
    const ctx = await mount(['alpha', 'beta'])
    ctx.tools.register(tool('alpha', 'Alpha   first line.\nDetailed second line.', { order: 'TOOL_READ', text: 'Use alpha.' }))
    ctx.tools.register(tool('beta'))
    ctx.tools.register(tool('gamma'))
    const { agent } = await agentScope(ctx, 'first')

    const names = ctx.tools.getAll(agent).map(definition => definition.name)
    expect(names).toEqual(['load_tools', 'gamma'])
    expect(ctx.tools.get('alpha', agent)).toBeUndefined()
    expect(ctx.tools.get('alpha')).toBeUndefined()
    expect(ctx.tools.get('load_tools', agent)).toBeDefined()

    const assembly = await ctx.systemPrompt.assemble({ scope: agent })
    expect(assembly.tools.map(schema => schema.name)).toEqual(['gamma', 'load_tools'])
    expect(assembly.sections.find(section => section.name === 'tools:on-demand')?.text).toBe([
      '### On-demand tools',
      'These tools are not in your tool list. Before calling one, load it with load_tools.',
      '- alpha: Alpha first line.\n- beta: tool beta',
    ].join('\n\n'))
    expect(assembly.sections.find(section => section.name === 'tool:alpha')?.text).toBe('')
  })

  it('loads requested tools into one Agent only and hides them from every other Agent', async () => {
    const ctx = await mount(['alpha', 'beta'])
    ctx.tools.register(tool('alpha', 'tool alpha', { order: 'TOOL_READ', text: 'Use alpha.' }))
    ctx.tools.register(tool('beta'))
    const first = await agentScope(ctx, 'first')
    const second = await agentScope(ctx, 'second')

    expect(await load(ctx, first.agent, ['alpha', 'alpha'])).toMatchObject({ isError: false, value: 'Loaded: alpha.' })
    expect(await load(ctx, first.agent, ['beta', 'alpha']))
      .toMatchObject({ isError: false, value: 'Loaded: beta.\nAlready loaded: alpha.' })
    expect(ctx.tools.getAll(first.agent).map(definition => definition.name)).toEqual(['load_tools', 'alpha', 'beta'])
    expect(ctx.tools.get('alpha', first.agent)).toBeDefined()
    expect(ctx.tools.getAll(second.agent).map(definition => definition.name)).toEqual(['load_tools'])
    expect(ctx.tools.get('alpha', second.agent)).toBeUndefined()
    const assembly = await ctx.systemPrompt.assemble({ scope: first.agent })
    expect(assembly.sections.find(section => section.name === 'tool:alpha')?.text).toBe('Use alpha.')
  })

  it('rejects an agentless, empty, or unoffered load without activating any requested name', async () => {
    const ctx = await mount(['alpha'])
    ctx.tools.register(tool('alpha'))
    const { agent } = await agentScope(ctx, 'first')

    expect(await load(ctx, undefined, ['alpha'])).toMatchObject({ isError: true, error: { message: 'load_tools requires an agent' } })
    expect(await load(ctx, agent, [])).toMatchObject({ isError: true, error: { message: 'load_tools requires at least one tool name' } })
    expect(await load(ctx, agent, ['alpha', 'gamma'])).toMatchObject({
      isError: true,
      error: { message: 'on-demand tools do not include "gamma"; use names from the on-demand tool list' },
    })
    expect(ctx.tools.getAll(agent).map(definition => definition.name)).toEqual(['load_tools'])
  })

  it('keeps every tool declared and leaves the catalog empty where the loader is restricted away', async () => {
    const ctx = await mount(['alpha'])
    ctx.tools.register(tool('alpha'))
    const restricted = await agentScope(ctx, 'restricted')
    const peer = await agentScope(ctx, 'peer')
    restricted.scope.ctx.tools.restrict({ deny: ['load_tools'] })

    expect(ctx.tools.getAll(restricted.agent).map(definition => definition.name)).toEqual(['alpha'])
    expect(ctx.tools.getAll(peer.agent).map(definition => definition.name)).toEqual(['load_tools'])
    expect(ctx.tools.get('alpha', restricted.agent)).toBeDefined()
    const restrictedAssembly = await ctx.systemPrompt.assemble({ scope: restricted.agent })
    expect(restrictedAssembly.sections.find(section => section.name === 'tools:on-demand')?.text).toBe('')
    const peerAssembly = await ctx.systemPrompt.assemble({ scope: peer.agent })
    expect(peerAssembly.sections.find(section => section.name === 'tools:on-demand')?.text).toContain('### On-demand tools')
  })

  it('leaves declarations unchanged when no on-demand configuration is present', async () => {
    const ctx = await mount()
    ctx.tools.register(tool('alpha'))
    const { agent } = await agentScope(ctx, 'first')

    expect(ctx.tools.getAll(agent).map(definition => definition.name)).toEqual(['alpha'])
    expect(ctx.tools.get('load_tools', agent)).toBeUndefined()
    const assembly = await ctx.systemPrompt.assemble({ scope: agent })
    expect(assembly.sections.find(section => section.name === 'tools:on-demand')).toBeUndefined()
  })
})
