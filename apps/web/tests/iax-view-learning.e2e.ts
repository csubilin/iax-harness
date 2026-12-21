/** View events feed a logged model turn and a workspace reference through the real Web composition. */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { captureStableAria, compareOrRefreshGolden, launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, REPO_ROOT } from './support.ts'

const PROVIDER = 'view-learning-test'
const SAVE = 'iax_view_save_business_reference'
const DONE = 'Saved the layer review demonstration.'
const MODE = webSnapshotMode()
const EXPECTED = fileURLToPath(new URL('./expected/iax-view-learning/learned.expected.md', import.meta.url))

class DemonstrationAdapter extends LlmAdapter {
  override async listModels(provider: string) { return [{ provider, id: 'scripted', name: 'Scripted' }] }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const learning = options.messages.flatMap(message => message.content)
      .find(block => block.type === 'text' && block.text.startsWith('请从这次视图操作示范'))
    if (learning?.type === 'text' && !options.messages.some(message => message.role === 'tool')) {
      const capture = JSON.parse(learning.text.split('\n\n').at(-1)!) as {
        id: string
        observations: { facts: { kind: string }[] }
      }
      expect(capture.observations.facts.map(fact => fact.kind)).toEqual(['selection.changed', 'edit.committed'])
      const id = brandString<ToolCallId>('save-demonstration')
      const args = JSON.stringify({
        capture_id: capture.id,
        title: 'Review layer',
        intent: { text: 'Prepare selected entities for review.', evidence: [2] },
        steps: [{ text: 'Select entities and set their layer to Review.', evidence: [1, 2] }],
        rules: [],
        unknowns: ['Which entities belong on the review layer?'],
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: SAVE, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: SAVE, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = learning === undefined ? 'Ready for a demonstration.' : DONE
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it.skipIf(MODE === 'record')('learns recent drawing operations through the Web preview', async () => {
  const scaffold = await launchWebScaffold({
    profile: { hmr: false, packages: [{ dir: join(REPO_ROOT, 'packages/iax/views'), enabled: true }] },
  })
  let browser: Browser | undefined
  try {
    const workspace = join(scaffold.workspaceCwd, 'workspace')
    await mkdir(workspace, { recursive: true })
    await writeFile(join(workspace, 'sheet.iaxp'), 'drawing fixture')
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], new DemonstrationAdapter()))
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: 'scripted' })
    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    // The frame supplies deterministic wire events without depending on GPU availability.
    await page.route('**/IaxDrawingView.html?*', route => route.fulfill({
      contentType: 'text/html',
      body: '<script>window.Module = { HEAPU8: new Uint8Array(1024), _malloc: () => 1, _free() {}, _iamOpenBytes() {} };</script>',
    }))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const input = page.locator('[data-composer-input]').first()
    const initialTurn = scaffold.whenTurnSettled()
    await input.fill('I will demonstrate a drawing review.')
    await input.press('Enter')
    const sessionId = await initialTurn
    await page.locator('[data-sidebar-right-expand]').click()
    await page.locator('[data-sidebar-right-guide-entry="files"]').click()
    const handshake = page.waitForResponse(response => response.url().endsWith('/iam-drawingview/session/capability'))
    await page.locator('[data-files-entry="file"]').getByRole('button', { name: 'sheet.iaxp', exact: true }).click()
    expect((await handshake).ok()).toBe(true)

    const learn = page.getByRole('button', { name: 'Learn recent operations', exact: true })
    await learn.click()
    await expect.poll(() => page.getByText('Perform a demonstration in the view before requesting analysis.').isVisible()).toBe(true)

    const frame = page.frame({ url: /\/IaxDrawingView\.html/ })
    if (frame === null) throw new Error('Drawing preview frame did not load.')
    await frame.evaluate(() => {
      const base = {
        schema: 'iax.iam.view-event/1',
        view: { id: 'drawing.browse', domain: 'drawing', mode: 'browse' },
        document: { name: 'sheet.iaxp', hasRevision: false },
      }
      parent.postMessage({ channel: 'iam-view-event', payload: {
        ...base, eventId: 'selection-1', kind: 'selection.changed', sequence: 1,
        selection: { version: 1, count: 1, refs: [{ kind: 'handle', value: 'CE1' }] },
      } }, location.origin)
      parent.postMessage({ channel: 'iam-view-event', payload: {
        ...base, eventId: 'edit-2', kind: 'edit.committed', sequence: 2,
        edit: { operation: 'set-layer', before: 'Draft', after: 'Review' },
      } }, location.origin)
    })
    const learned = scaffold.whenTurnSettled()
    const release = Promise.withResolvers<undefined>()
    await page.route('**/iam-drawingview/agent/analyze', async (route) => {
      await release.promise
      await route.continue()
    }, { times: 1 })
    try {
      await learn.focus()
      expect(await learn.evaluate(button => document.activeElement === button)).toBe(true)
      await learn.press('Enter')
      await expect.poll(() => page.getByRole('button', { name: 'Submitting operations…' }).isDisabled()).toBe(true)
    } finally {
      release.resolve(undefined)
    }
    await expect.poll(() => page.getByText('Learning requested. Check the conversation for the result.').isVisible()).toBe(true)
    await page.getByText(DONE, { exact: true }).waitFor()
    expect(await learned).toBe(sessionId)
    const directory = join(workspace, '.iax/view-business-references')
    const files = await readdir(directory)
    expect(files).toHaveLength(1)
    const saved = JSON.parse(await readFile(join(directory, files[0]!), 'utf8'))
    expect(saved).toMatchObject({
      document: 'sheet.iaxp', status: 'draft',
      analysis: { title: 'Review layer', steps: [{ evidence: [1, 2] }] },
    })
    const events = await scaffold.ctx.sessions.get(sessionId)?.readEvents()
    const prompt = events?.flatMap(event => event.type === 'user/message' ? event.data.content : [])
      .find(block => block.type === 'text' && block.text.startsWith('请从这次视图操作示范'))
    if (prompt?.type !== 'text') throw new Error('Learning request is missing from the Session log.')
    const instructions = prompt.text.split('\n\n').slice(0, -1).join('\n\n')
    const aria = await captureStableAria(page, '[data-iax-view-learning]', workspace)
    expect(await page.locator('[data-iax-view-learning]').evaluate(node =>
      node.clientHeight >= node.scrollHeight && node.clientWidth >= node.scrollWidth)).toBe(true)
    await compareOrRefreshGolden(EXPECTED, `## Preview\n\n${aria}\n\n## Logged learning request\n\n${instructions}\n\n## Assistant response\n\n${DONE}`, MODE)
  } finally {
    try { await browser?.close() } finally { await scaffold.close() }
  }
}, 120_000)
