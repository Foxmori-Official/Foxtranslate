// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PageTranslator } from '../../src/content/page'
import { DEFAULT_PAGE_CONFIG } from '../../src/shared/pageConfig'

let config = structuredClone(DEFAULT_PAGE_CONFIG)
let translator: PageTranslator
let observer: TestObserver
let releases: Array<() => void>
let requests: number

class TestObserver {
  elements = new Set<Element>()
  constructor(private callback: IntersectionObserverCallback) { observer = this }
  observe(el: Element) { this.elements.add(el) }
  unobserve(el: Element) { this.elements.delete(el) }
  disconnect() { this.elements.clear() }
  intersect() {
    this.callback([...this.elements].map(target => ({ target, isIntersecting: true }) as IntersectionObserverEntry), this as unknown as IntersectionObserver)
  }
}

function setPageParagraphs(count: number) {
  document.body.innerHTML = '<main>' + Array.from({ length: count }, (_, n) => `<p>This paragraph contains useful information about language learning, example ${n}.</p>`).join('') + '</main>'
}

beforeEach(() => {
  config = structuredClone(DEFAULT_PAGE_CONFIG)
  config.engine.provider = 'deepl'
  releases = []
  requests = 0
  setPageParagraphs(40)
  vi.stubGlobal('IntersectionObserver', TestObserver)
  vi.stubGlobal('requestIdleCallback', (fn: IdleRequestCallback) => setTimeout(() => fn({ didTimeout: false, timeRemaining: () => 50 }), 0))
  vi.stubGlobal('cancelIdleCallback', clearTimeout)
  vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn((msg: { kind: string }) => {
    if (msg.kind !== 'translate') return Promise.resolve({ ok: true, data: null })
    requests++
    return new Promise(resolve => releases.push(() => resolve({ ok: true, data: { text: '这是翻译结果。', engine: 'fixture' } })))
  }) } })
  translator = new PageTranslator(() => config)
})

afterEach(async () => {
  if (translator.isActive()) await translator.toggle()
  for (const resolve of releases) resolve()
  await Promise.resolve()
  vi.unstubAllGlobals()
})

async function start() {
  await translator.toggle()
  await vi.waitFor(() => expect(observer.elements.size).toBe(40))
  observer.intersect()
}

it.each([1, 5, 8])('admits %s single requests and refills after each result', async concurrency => {
  config.batch.concurrency = concurrency
  await start()
  expect(requests).toBe(concurrency)
  releases[0]()
  await vi.waitFor(() => expect(requests).toBe(concurrency + 1))
})

it.each(['google', 'bing'])('queues the whole page for %s with 64 single requests independent of settings', async provider => {
  setPageParagraphs(80)
  config.engine.provider = provider
  config.batch.concurrency = 1
  await translator.toggle()
  await vi.waitFor(() => expect(requests).toBe(64))
  expect(observer.elements.size).toBe(0)
  releases.shift()!()
  await vi.waitFor(() => expect(requests).toBe(65))
  for (let done = 1; done < 80;) {
    await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
    const active = releases.splice(0)
    active.forEach(resolve => resolve())
    done += active.length
  }
  await vi.waitFor(() => expect(translator.translatedCount).toBe(80))
})

it('translates Japanese headings, short links and card labels once per unit', async () => {
  config.engine.provider = 'google'
  document.body.innerHTML = `
    <main lang="ja">
      <h2 id="heading">最新<strong>情報</strong></h2>
      <p id="introduction">日本庭園の自然観察資料を毎週公開しています。</p>
      <nav><a id="link" href="#heading">作品一覧</a></nav>
      <div><span id="label">開催日</span></div>
      <section lang="zh-CN"><p id="chinese">这段文字已经是简体中文。</p></section>
      <div contenteditable><p id="draft">日本庭園の非公開の下書きです。</p></div>
    </main>`
  await translator.toggle()
  await vi.waitFor(() => expect(requests).toBe(4))
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: '作品一覧', sourceLang: 'ja' }))
  releases.forEach(resolve => resolve())
  await vi.waitFor(() => expect(translator.translatedCount).toBe(4))
  for (const id of ['heading', 'introduction', 'link', 'label']) {
    expect(document.querySelectorAll(`#${id} tv-translation`)).toHaveLength(1)
  }
  expect(document.querySelector('#draft tv-translation')).toBeNull()
  expect(document.querySelector('#chinese tv-translation')).toBeNull()
})

it('supplies enough paragraphs for multiple full AI batches instead of stopping at four', async () => {
  config.engine.provider = 'foxmori'
  config.batch.concurrency = 3
  config.batch.maxTexts = 8
  await start()
  expect(requests).toBe(24)
})

it('uses single request admission when AI batching is disabled', async () => {
  config.engine.provider = 'openai'
  config.batch.enabled = false
  config.batch.concurrency = 5
  await start()
  expect(requests).toBe(5)
})

it('retries every failed unit once, including offscreen units, within the current limit', async () => {
  config.batch.concurrency = 2
  let fail = true
  let active = 0, maximum = 0
  const calls: string[] = []
  vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn(async (msg: { kind: string; text: string }) => {
    if (msg.kind !== 'translate') return { ok: true, data: null }
    calls.push(msg.text)
    if (fail) return msg.text.includes('example 0.')
      ? { ok: true, data: { text: '成功译文' } } : { ok: false, error: 'fixture failure' }
    maximum = Math.max(maximum, ++active)
    await new Promise(resolve => setTimeout(resolve, 2))
    active--
    return { ok: true, data: { text: '重试成功' } }
  }) } })
  await start()
  await vi.waitFor(() => expect(translator.failedCount).toBe(39))
  expect(document.querySelectorAll('[data-tv-error]')).toHaveLength(39)
  document.querySelector<HTMLButtonElement>('.tv-error-retry')!.click()
  expect(calls).toHaveLength(40)
  // No new intersection event is fired for the retry wave.
  document.querySelectorAll('p')[1].remove()
  fail = false
  translator.retryFailed()
  translator.retryFailed()
  await vi.waitFor(() => expect(translator.translatedCount).toBe(39))
  expect(calls).toHaveLength(78)
  expect(maximum).toBeLessThanOrEqual(2)
  expect(document.querySelectorAll('[data-tv-error]')).toHaveLength(0)
  expect(translator.failedCount).toBe(0)
})

it('applies changed limits without cancelling active work or admitting extra work after a decrease', async () => {
  config.batch.concurrency = 2
  await start()
  expect(requests).toBe(2)
  config.batch.concurrency = 5
  translator.refreshConcurrency()
  expect(requests).toBe(5)
  config.batch.concurrency = 1
  translator.refreshConcurrency()
  for (const resolve of releases.slice(0, 4)) resolve()
  await vi.waitFor(() => expect(translator.translatedCount).toBe(4))
  expect(requests).toBe(5)
  releases[4]()
  await vi.waitFor(() => expect(requests).toBe(6))
})

it('switches failed and in-flight paragraphs to the new engine without touching finished results', async () => {
  config.batch.concurrency = 2
  const cancelled: string[] = []
  vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn((msg: { kind: string; text: string; requestId: string }) => {
    if (msg.kind === 'cancelTranslation') {
      cancelled.push(msg.requestId)
      return Promise.resolve({ ok: true })
    }
    if (config.engine.provider === 'bing') return Promise.resolve({ ok: true, data: { text: '新版引擎的译文' } })
    if (msg.text.includes('example 0.')) return Promise.resolve({ ok: true, data: { text: '应当保留的译文' } })
    if (msg.text.includes('example 1.')) return Promise.resolve({ ok: false, error: 'old engine failure' })
    return new Promise(resolve => releases.push(() => resolve({ ok: false, error: 'late old engine failure' })))
  }) } })
  await start()
  await vi.waitFor(() => expect([translator.translatedCount, translator.failedCount, releases.length]).toEqual([1, 1, 2]))
  config.engine.provider = 'bing'
  translator.useNewEngine()
  await vi.waitFor(() => expect(translator.translatedCount).toBe(40))
  expect(cancelled).toHaveLength(2)
  for (const release of releases) release()
  await Promise.resolve()
  expect(document.querySelectorAll('[data-tv-error]')).toHaveLength(0)
  expect(document.querySelectorAll('p')[0].textContent).toContain('应当保留的译文')
  expect(document.querySelectorAll('p')[1].textContent).toContain('新版引擎的译文')
})
