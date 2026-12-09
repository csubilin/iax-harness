/** Shell-owned shared-insights-host form; settings stay in the Desktop process. */
const api = window.dshInsightsSettings
const zh = navigator.language.toLowerCase().startsWith('zh')
const copy = zh ? {
  title: '共享洞察主机',
  intro: '将此桌面端的算法洞察发送到共享 Web 后端。保存后重启应用生效。',
  endpoint: '接收基地址',
  token: '接收 token',
  enabled: '向此主机发送已授权的洞察',
  aggregate: '同时发送自动的无内容聚合信号',
  save: '保存',
  close: '关闭',
  saved: '已保存。重启应用后生效。',
  endpointError: '请输入完整的 http:// 或 https:// URL。',
  tokenError: '请输入接收 token。',
  missing: '设置桥不可用。',
} : {
  title: 'Shared insights host',
  intro: 'Send algorithm insights from this Desktop to a shared Web backend. Save, then restart the app to apply.',
  endpoint: 'Ingest base URL',
  token: 'Ingest token',
  enabled: 'Send consented insights to this host',
  aggregate: 'Also send automatic content-free aggregate signals',
  save: 'Save',
  close: 'Close',
  saved: 'Saved. Restart the app to apply.',
  endpointError: 'Enter a full http:// or https:// URL.',
  tokenError: 'Enter the ingest token.',
  missing: 'The settings bridge is unavailable.',
}

const $ = (id) => document.getElementById(id)
const fields = {
  endpoint: /** @type {HTMLInputElement} */ ($('endpoint')),
  token: /** @type {HTMLInputElement} */ ($('token')),
  enabled: /** @type {HTMLInputElement} */ ($('enabled')),
  aggregate: /** @type {HTMLInputElement} */ ($('aggregate')),
}
const status = $('status')
const save = $('save')
const close = $('close')

document.documentElement.lang = zh ? 'zh-CN' : 'en'
$('title').textContent = copy.title
$('intro').textContent = copy.intro
$('endpoint-label').textContent = copy.endpoint
$('token-label').textContent = copy.token
$('enabled-label').textContent = copy.enabled
$('aggregate-label').textContent = copy.aggregate
save.textContent = copy.save
close.textContent = copy.close
document.title = copy.title

function say(text, tone = '') {
  status.textContent = text
  status.dataset.tone = tone
}

function values() {
  return {
    endpoint: fields.endpoint.value.trim(),
    token: fields.token.value.trim(),
    enabled: fields.enabled.checked,
    aggregateSignals: fields.aggregate.checked,
  }
}

async function load() {
  if (api === undefined) {
    say(copy.missing, 'error')
    save.disabled = true
    return
  }
  try {
    const settings = await api.get()
    fields.endpoint.value = settings.endpoint
    fields.token.value = settings.token
    fields.enabled.checked = settings.enabled
    fields.aggregate.checked = settings.aggregateSignals
  } catch (error) {
    say(String(error), 'error')
  }
}

$('form').addEventListener('submit', async (event) => {
  event.preventDefault()
  if (api === undefined) return
  const next = values()
  if (next.enabled && !/^https?:\/\/\S+$/u.test(next.endpoint)) {
    say(copy.endpointError, 'error')
    fields.endpoint.focus()
    return
  }
  if (next.enabled && next.token.length === 0) {
    say(copy.tokenError, 'error')
    fields.token.focus()
    return
  }
  save.disabled = true
  try {
    const result = await api.save(next)
    if (!result.ok) {
      say(result.field === 'token' ? copy.tokenError : copy.endpointError, 'error')
      return
    }
    say(copy.saved)
  } catch (error) {
    say(String(error), 'error')
  } finally {
    save.disabled = false
  }
})

close.addEventListener('click', () => { api?.close() })
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') api?.close()
})

void load()
