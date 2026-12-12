/** Shell-owned shared-insights-host form; settings and copy stay in the Desktop process. */
const api = window.dshInsightsSettings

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
let copy

/** Apply the copy the main process localized for the current app language. */
function applyCopy(value) {
  copy = value
  $('title').textContent = value.title
  $('intro').textContent = value.intro
  $('endpoint-label').textContent = value.endpoint
  $('token-label').textContent = value.token
  $('enabled-label').textContent = value.enabled
  $('aggregate-label').textContent = value.aggregate
  save.textContent = value.save
  close.textContent = value.close
  document.title = value.title
}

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
  if (api === undefined) return
  try {
    const view = await api.get()
    applyCopy(view.copy)
    fields.endpoint.value = view.settings.endpoint
    fields.token.value = view.settings.token
    fields.enabled.checked = view.settings.enabled
    fields.aggregate.checked = view.settings.aggregateSignals
    save.disabled = false
  } catch (error) {
    say(String(error), 'error')
  }
}

document.documentElement.lang = navigator.language
save.disabled = true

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
