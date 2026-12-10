import '../shared/i18n-pages'
import { LANGS } from '../core/langs'
import { appSidebar } from '../shared/appShell'
import { BUILTIN_ENGINES, engineName } from '../shared/engines'
import { resolveUiLang } from '../shared/i18n'
import { uiCopy } from '../shared/interface'
import { DEFAULT_PAGE_CONFIG, getPageConfig } from '../shared/pageConfig'
import type { BgRequest, BgResponse } from '../shared/protocol'
import { TEXT_TRANSLATION_MAX_CHARS } from '../shared/translationLimits'

const config = await getPageConfig().catch(() => DEFAULT_PAGE_CONFIG)
const lang = resolveUiLang(config.uiLang)
const localized = (zh: string, en: string): string => lang === 'zh-CN' ? zh : en

document.documentElement.lang = lang
const title = uiCopy('text', lang)
document.title = `Foxtranslate · ${title}`
document.querySelector('.fox-shell')!.prepend(appSidebar('text', lang))
document.querySelector('#page-title')!.textContent = title
document.querySelector('#engine-label')!.textContent = localized('翻译引擎', 'Translation engine')
document.querySelector('#target-label')!.textContent = uiCopy('target', lang)
document.querySelector('#source-label')!.textContent = localized('原文', 'Original')
document.querySelector('#output-label')!.textContent = localized('译文', 'Translation')

const engine = document.querySelector<HTMLSelectElement>('#engine')!
const target = document.querySelector<HTMLSelectElement>('#target')!
const source = document.querySelector<HTMLTextAreaElement>('#source')!
const output = document.querySelector<HTMLTextAreaElement>('#output')!
const translate = document.querySelector<HTMLButtonElement>('#translate')!
const clear = document.querySelector<HTMLButtonElement>('#clear')!
const copy = document.querySelector<HTMLButtonElement>('#copy')!
const status = document.querySelector<HTMLElement>('#status')!
const length = document.querySelector<HTMLElement>('#length')!

for (const choice of config.engine.choices) {
  const builtin = BUILTIN_ENGINES.find(entry => entry.id === choice.id)
  const name = builtin ? engineName(builtin, lang) : choice.name ?? localized('自定义服务', 'Custom service')
  engine.add(new Option(name, choice.id))
}
if (config.engine.choices.some(choice => choice.id === config.engine.provider)) engine.value = config.engine.provider

for (const entry of LANGS) {
  if (entry.native) target.add(new Option(entry.native, entry.code))
}
if (Array.from(target.options).some(option => option.value === config.general.targetLang)) target.value = config.general.targetLang

source.maxLength = TEXT_TRANSLATION_MAX_CHARS
source.placeholder = localized('在这里粘贴或输入文本', 'Paste or type text here')
output.placeholder = localized('译文将在这里显示', 'Your translation will appear here')
translate.textContent = localized('翻译', 'Translate')
clear.textContent = localized('清空', 'Clear')
copy.textContent = localized('复制译文', 'Copy translation')

let requestId: string | undefined
const number = new Intl.NumberFormat(lang)
function updateControls(): void {
  translate.disabled = !engine.value || !source.value.trim() || !!requestId
  clear.disabled = !source.value
  copy.disabled = !output.value
  length.textContent = `${number.format(source.value.length)} / ${number.format(TEXT_TRANSLATION_MAX_CHARS)}`
}

function showStatus(message = '', failed = false): void {
  status.textContent = message
  status.classList.toggle('error', failed)
}

function resetTranslation(): void {
  if (requestId) {
    const message: BgRequest = { kind: 'cancelTranslation', requestId }
    requestId = undefined
    void chrome.runtime.sendMessage(message).catch(() => {})
  }
  output.value = ''
  showStatus()
  updateControls()
}

source.addEventListener('input', resetTranslation)
engine.addEventListener('change', resetTranslation)
target.addEventListener('change', resetTranslation)
window.addEventListener('pagehide', resetTranslation)
clear.addEventListener('click', () => {
  source.value = ''
  resetTranslation()
  source.focus()
})
copy.addEventListener('click', async () => {
  const text = output.value
  try {
    await navigator.clipboard.writeText(text)
    if (output.value === text) showStatus(localized('译文已复制', 'Translation copied'))
  } catch {
    if (output.value === text) showStatus(localized('无法复制，请选中译文后手动复制。', 'Could not copy. Select the translation and copy it manually.'), true)
  }
})

document.querySelector('#translation-form')!.addEventListener('submit', async event => {
  event.preventDefault()
  if (translate.disabled) return
  const id = crypto.randomUUID()
  const message: BgRequest = {
    kind: 'translate', scope: 'text', text: source.value.trim(),
    sourceLang: 'auto', targetLang: target.value, provider: engine.value,
    requestId: id, immediate: true,
  }
  requestId = id
  output.value = ''
  showStatus(uiCopy('translating', lang))
  updateControls()
  try {
    const response: BgResponse<{ text: string }> = await chrome.runtime.sendMessage(message)
    if (requestId !== id) return
    if (!response.ok) throw new Error(response.error)
    output.value = response.data.text
    showStatus()
  } catch (error) {
    if (requestId === id) {
      const detail = error instanceof Error ? error.message : String(error)
      showStatus(localized('翻译失败。', 'Translation failed.') + ' ' + detail, true)
    }
  } finally {
    if (requestId === id) {
      requestId = undefined
      updateControls()
    }
  }
})

updateControls()
