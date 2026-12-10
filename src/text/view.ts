import { watchUiLang } from '../shared/i18n-pages'
import editor from './editor.html?raw'
import { LANGS } from '../core/langs'
import { appSidebar } from '../shared/appShell'
import { BUILTIN_ENGINES, engineName } from '../shared/engines'
import { resolveUiLang, type ResolvedLang } from '../shared/i18n'
import { uiCopy } from '../shared/interface'
import { DEFAULT_PAGE_CONFIG, getPageConfig } from '../shared/pageConfig'
import type { BgRequest, BgResponse } from '../shared/protocol'
import { TEXT_TRANSLATION_MAX_CHARS } from '../shared/translationLimits'

export async function mountText(root: HTMLElement, embedded = false): Promise<() => void> {
  const config = await getPageConfig().catch(() => DEFAULT_PAGE_CONFIG)
  let services = config.engine
  let lang = resolveUiLang(config.uiLang)
  const localized = (zh: string, en: string): string => lang === 'zh-CN' ? zh : en
  const template = document.createElement('template')
  template.innerHTML = editor
  root.append(template.content)
  let sidebar: HTMLElement | undefined
  const field = <T extends HTMLElement>(selector: string): T => root.querySelector<T>(selector)!
  const heading = field('#page-title')

  const engine = field<HTMLSelectElement>('#engine')
  const target = field<HTMLSelectElement>('#target')
  const source = field<HTMLTextAreaElement>('#source')
  const output = field<HTMLTextAreaElement>('#output')
  const translate = field<HTMLButtonElement>('#translate')
  const clear = field<HTMLButtonElement>('#clear')
  const copy = field<HTMLButtonElement>('#copy')
  const status = field<HTMLElement>('#status')
  const length = field<HTMLElement>('#length')

  for (const entry of LANGS) {
    if (entry.native) target.add(new Option(entry.native, entry.code))
  }
  if (Array.from(target.options).some(option => option.value === config.general.targetLang)) target.value = config.general.targetLang

  source.maxLength = TEXT_TRANSLATION_MAX_CHARS
  let requestId: string | undefined
  type Status = '' | 'pending' | 'copied' | 'copyError' | 'failed'
  let currentStatus: Status = ''
  let statusDetail = ''

  function refreshTexts(next: ResolvedLang): void {
    lang = next
    heading.textContent = uiCopy('text', lang)
    if (!embedded) {
      document.documentElement.lang = lang
      document.title = `Foxtranslate · ${heading.textContent}`
      sidebar?.remove()
      sidebar = appSidebar('text', lang)
      root.prepend(sidebar)
    }
    field('#engine-label').textContent = localized('翻译引擎', 'Translation engine')
    field('#target-label').textContent = uiCopy('target', lang)
    field('#source-label').textContent = localized('原文', 'Original')
    field('#output-label').textContent = localized('译文', 'Translation')
    renderEngines()
    source.placeholder = localized('在这里粘贴或输入文本', 'Paste or type text here')
    output.placeholder = localized('译文将在这里显示', 'Your translation will appear here')
    translate.textContent = localized('翻译', 'Translate')
    clear.textContent = localized('清空', 'Clear')
    copy.textContent = localized('复制译文', 'Copy translation')
    renderStatus()
    updateControls()
  }

  function renderEngines(): void {
    const previous = engine.value
    engine.replaceChildren(...services.choices.map(choice => {
      const builtin = BUILTIN_ENGINES.find(entry => entry.id === choice.id)
      const name = builtin ? engineName(builtin, lang) : choice.name ?? localized('自定义服务', 'Custom service')
      return new Option(name, choice.id)
    }))
    const selected = services.choices.find(choice => choice.id === previous)
      ?? services.choices.find(choice => choice.id === services.provider)
    if (selected) engine.value = selected.id
    if (previous && engine.value !== previous) resetTranslation()
  }

  function updateControls(): void {
    translate.disabled = !engine.value || !source.value.trim() || !!requestId
    clear.disabled = !source.value
    copy.disabled = !output.value
    const number = new Intl.NumberFormat(lang)
    length.textContent = `${number.format(source.value.length)} / ${number.format(TEXT_TRANSLATION_MAX_CHARS)}`
  }

  function renderStatus(): void {
    const messages: Record<Status, string> = {
      '': '',
      pending: uiCopy('translating', lang),
      copied: localized('译文已复制', 'Translation copied'),
      copyError: localized('无法复制，请选中译文后手动复制。', 'Could not copy. Select the translation and copy it manually.'),
      failed: localized('翻译失败。', 'Translation failed.') + ' ' + statusDetail,
    }
    status.textContent = messages[currentStatus]
    status.classList.toggle('error', currentStatus === 'failed' || currentStatus === 'copyError')
  }

  function showStatus(next: Status = '', detail = ''): void {
    currentStatus = next
    statusDetail = detail
    renderStatus()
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
      if (output.value === text) showStatus('copied')
    } catch {
      if (output.value === text) showStatus('copyError')
    }
  })

  field('#translation-form').addEventListener('submit', async event => {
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
    showStatus('pending')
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
        showStatus('failed', detail)
      }
    } finally {
      if (requestId === id) {
        requestId = undefined
        updateControls()
      }
    }
  })

  refreshTexts(lang)
  watchUiLang(refreshTexts)
  return () => {
    void getPageConfig().then(config => {
      services = config.engine
      renderEngines()
      updateControls()
    }).catch(() => {})
  }
}
