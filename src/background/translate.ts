/**
 * background/translate.ts — translate() 唯一入口管线，见 docs/architecture.md 的「翻译管线」。
 *
 *   cache.get → mask → glossary → 引擎路由（免费链冷却降级 / BYOK 单发 /
 *   supportsBatch + batch.enabled 走 BatchQueue）→ restore placeholders
 *   → cache.set（key 含有效术语表的摘要，术语表变更即失效）
 *
 * 免费链（OpenImmersive 式）：配置引擎优先，失败后暂时跳过，依次尝试
 * FREE_CHAIN 其余引擎，全失败抛合并错误；BYOK 不进链（配置错误不静默掩盖）。
 */

import { ENGINE_REQUEST_TIMEOUT_MS, type Config } from '../shared/config'
import { normalizeConcurrency } from '../shared/translationLimits'
import type { AiChatMessage } from '../shared/protocol'
import { assertHostPermission, parseHttpEndpoint } from '../shared/endpoint'
import { isAiProvider } from '../shared/engines'
import { maskSensitive, type MaskEntity } from '../core/mask'
import { restorePlaceholders } from '../core/placeholders'
import {
  compileGlossary,
  type CompiledGlossary,
  type GlossaryEntity,
  type GlossaryTerm,
} from '../core/glossary'
import { textHash, splitLongText } from '../core/text'
import { scriptStats } from '../core/detect'
import { langName } from '../core/langs'
import { BUILTIN_EXPERTS } from '../core/experts'
import { ENGINES, FREE_CHAIN, resolveEngine, FOXMORI_ENDPOINT } from './engines'
import type { Engine, EngineContext, EngineResult } from './engines'
import { getFetch, httpError } from './engines/fetch'
import { cacheKey, get as cacheGet, set as cacheSet } from './cache'
import { getBatchQueue } from './batch'
import { resolveEffectiveGlossary } from './glossaryLibs'
import { BatchFormatError, stableDigest, scheduleRequest, translationIdentity } from './requestPolicy'

export interface TranslateOptions {
  bypassCache?: boolean
  exactProvider?: boolean
  immediate?: boolean
  scope?: 'youtube' | 'page' | 'text'
  signal?: AbortSignal
  targetLang: string
  sourceLang?: string
  /** 页面摘要上下文（content 侧 getPageContext 提取）：仅 AI 引擎注入 system prompt */
  context?: string
}

// ── 免费链冷却（模块级 Map：engineId → 过期时间戳）───────────────────────────

const COOLDOWN_MS = 60_000
const cooldowns = new Map<string, { until: number; message: string }>()

/** 清空冷却表（测试用）。 */
export function resetCooldowns(): void {
  cooldowns.clear()
}

function activeCooldown(id: string) {
  const cooldown = cooldowns.get(id)
  return cooldown && cooldown.until > Date.now() ? cooldown : undefined
}

// ── mask / glossary 预处理的正逆实现 ─────────────────────────────────────────

interface Prepared {
  text: string
  maskEntities: MaskEntity[]
  glossEntities: GlossaryEntity[]
}

/** 正序：mask → glossary（占位符发送给引擎）。 */
function prepare(text: string, config: Config, glossary: CompiledGlossary): Prepared {
  let maskEntities: MaskEntity[] = []
  let t = text
  if (config.mask.enabled) {
    const m = maskSensitive(t)
    t = m.masked
    maskEntities = m.entities
  }
  let glossEntities: GlossaryEntity[] = []
  if (glossary.signature) {
    const g = glossary.apply(t)
    t = g.text
    glossEntities = g.entities
  }
  return { text: t, maskEntities, glossEntities }
}

/** Restore only tokens from the engine response, without reparsing restored values. */
function restorePrepared(prep: Prepared, translated: string): string {
  return restorePlaceholders(translated, prep.maskEntities, prep.glossEntities)
}

const glossaryMatchers = new WeakMap<GlossaryTerm[], { matcher: CompiledGlossary; signature: Promise<string> }>()

async function activeGlossary(config: Config) {
  const terms = await resolveEffectiveGlossary(config)
  let active = glossaryMatchers.get(terms)
  if (!active) {
    const matcher = compileGlossary(terms)
    active = { matcher, signature: matcher.signature ? stableDigest(matcher.signature).then(hash => `glossary2:${hash}`) : Promise.resolve('') }
    glossaryMatchers.set(terms, active)
  }
  return { matcher: active.matcher, signature: await active.signature }
}

// ── 全页摘要上下文感知（仅 AI 引擎生效）─────────────────────────────────────

export { isAiProvider } from '../shared/engines'

/**
 * 是否 AI 类引擎：provider 命中 AI 判定，或引擎声明 supportsBatch（编号 JSON
 * 批协议只有 LLM 引擎实现）。用 ENGINES 直查而不用 resolveEngine——后者对
 * 缺 key 的 BYOK 会抛，不能在缓存查询前改变既有行为。
 */
function isAiEngine(providerId: string): boolean {
  return isAiProvider(providerId) || !!ENGINES[providerId]?.supportsBatch
}

/** 注入 system prompt 的页面上下文块（导出供单测断言）。 */
export function pageContextBlock(context: string): string {
  return (
    `<page_context>\n${context}\n</page_context>\n` +
    'Use it only to resolve references and terminology; do not translate it.'
  )
}

/**
 * 把页面上下文注入激活专家的 systemPrompt（translate.ts 层做 prompt 构造，
 * 不动 openaiCompat.ts）：引擎 buildSystemPrompt 以 `${expert.systemPrompt} ...`
 * 开头，因此把上下文块前置到激活专家的 systemPrompt 即进入最终 system prompt。
 * 激活 id 不在 list 时引擎回退内置 general——此时改写/补种 general 条目保证命中。
 */
function withPageContext(config: Config, context: string): Config {
  const block = pageContextBlock(context)
  const experts = config.experts
  const list = Array.isArray(experts?.list) ? experts.list : []
  const activeId = experts?.activeId ?? 'general'
  const targetId = list.some((e) => e.id === activeId) ? activeId : 'general'
  const inject = (systemPrompt: string) => `${block}\n\n${systemPrompt}`
  let nextList = list.map((e) =>
    e.id === targetId ? { ...e, systemPrompt: inject(e.systemPrompt) } : e,
  )
  if (!nextList.some((e) => e.id === targetId)) {
    nextList = [...nextList, { ...BUILTIN_EXPERTS[0], systemPrompt: inject(BUILTIN_EXPERTS[0].systemPrompt) }]
  }
  return { ...config, experts: { ...experts, activeId: targetId, list: nextList } }
}

/** 归一化 opts.context：trim 后为空视为无；仅 AI 引擎保留（机器引擎忽略）。 */
function effectiveContext(opts: TranslateOptions, providerId: string): string | undefined {
  const ctx = opts.context?.trim()
  if (!ctx) return undefined
  return isAiEngine(providerId) ? ctx : undefined
}

function maskOutbound(text: string, config: Config): string {
  return config.mask.enabled ? maskSensitive(text).masked : text
}

/**
 * 缓存 key：promptSig = 有效术语签名；有页面上下文时追加 `ctx:textHash(context)`，
 * 不同页面（上下文不同）的同文翻译不串缓存；可配置引擎额外包含配置摘要。
 */
async function cacheNamespace(
  config: Config,
  glossarySig: string,
  context?: string,
  exactProvider = false,
): Promise<{ engine: string; promptSig: string }> {
  const promptSig = context ? `${glossarySig}|ctx:${textHash(context)}` : glossarySig
  const { provider } = config.engine
  let engine = FREE_CHAIN.includes(provider) ? provider : `${provider}:cfg3:${await translationIdentity(config)}`
  // Older masked results may include multiple restored copies, and free engines previously shared this cache with mask-off requests.
  if (config.mask.enabled) engine = `${engine}:mask2`
  // The default free chain may have cached a translation from a different engine.
  if (exactProvider && FREE_CHAIN.includes(provider)) engine = `exact:${engine}`
  return { engine, promptSig }
}

// ── 引擎路由 ────────────────────────────────────────────────────────────────

/** 单次引擎调用的超时控制：超时按引擎失败处理（免费链据此降级）。 */
async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number, cancellation?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const signal = cancellation ? AbortSignal.any([cancellation, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    signal.throwIfAborted()
    return await fn(signal)
  } finally { clearTimeout(timer) }
}

function request<T>(config: Config, fn: (signal: AbortSignal) => Promise<T>, priority = false, cancellation?: AbortSignal): Promise<T> {
  // Timeout begins after a slot is acquired, rather than expiring while waiting behind other requests.
  return scheduleRequest(config, () => withTimeout(fn, ENGINE_REQUEST_TIMEOUT_MS, cancellation), priority, cancellation)
}

/** 免费链：配置引擎优先，跳过仍在冷却的引擎，依次尝试其余引擎。 */
async function translateFreeChain(
  text: string,
  from: string,
  to: string,
  config: Config,
  preferred: Engine,
  options: Pick<TranslateOptions, 'immediate' | 'signal'>,
): Promise<EngineResult> {
  const order = [preferred.id, ...FREE_CHAIN.filter((id) => id !== preferred.id)]
  const errors: string[] = []
  for (const id of order) {
    options.signal?.throwIfAborted()
    let cooldown = activeCooldown(id)
    try {
      if (!cooldown) {
        const result = await request({ ...config, engine: { ...config.engine, provider: id } }, async signal => {
          // Work from another tab may fail while this request is waiting for a slot.
          cooldown = activeCooldown(id)
          if (cooldown) return
          try {
            return await ENGINES[id].translate(text, from, to, { config }, signal)
          } catch (error) {
            options.signal?.throwIfAborted()
            const delay = (error as { retryAfterMs?: number } | null)?.retryAfterMs ?? 0
            const cooldownMs = Number.isFinite(delay) ? Math.max(COOLDOWN_MS, Math.min(delay, 300_000)) : COOLDOWN_MS
            cooldowns.set(id, { until: Date.now() + cooldownMs, message: engineErrorMessage(error) })
            throw error
          }
        }, options.immediate, options.signal)
        if (result) return result
      }
      if (cooldown) {
        const seconds = Math.max(1, Math.ceil((cooldown.until - Date.now()) / 1000))
        errors.push(`${id}: ${cooldown.message} (retry in ${seconds}s)`)
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      errors.push(`${id}: ${engineErrorMessage(error)}`)
    }
  }
  throw new Error(`translate: all free engines failed (${errors.join(' | ')})`)
}

function engineErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim() || 'Request failed'
}

/**
 * BYOK 引擎的端点可能指向用户自建的任意域名（自定义接口/自托管/代理），
 * 这些不在 manifest 的 host_permissions 里，需要用户在设置页通过
 * optional_host_permissions 显式授权（权限最小化原则）。
 */
/**
 * 当前 provider 的端点 URL（导出供单测断言各分支）。
 * custom:<id> 动态实例从 config.engine.customEngines 查 entry.endpoint；
 * 查不到（配置未同步/已删除）返回 null，跳过权限检查（路由阶段 resolveEngine 会先抛）。
 */
export function endpointUrlOf(config: Config): string | null {
  const provider = config.engine.provider
  if (provider.startsWith('custom:')) {
    const entry = config.engine.customEngines.find((e) => e.id === provider.slice('custom:'.length))
    return entry?.endpoint.trim() ? entry.endpoint : null
  }
  switch (provider) {
    case 'openai':
      return config.engine.openai.endpoint || 'https://api.openai.com/v1'
    case 'deepseek':
      return config.engine.deepseek.endpoint || 'https://api.deepseek.com/v1'
    case 'claude':
      return 'https://api.anthropic.com'
    case 'gemini':
      return 'https://generativelanguage.googleapis.com'
    case 'foxmori':
      return FOXMORI_ENDPOINT
    case 'libretranslate':
      return config.engine.keys.libreUrl || 'https://libretranslate.com'
    case 'custom':
      return config.engine.custom.url
    default:
      return null
  }
}

async function assertEndpointPermission(config: Config): Promise<void> {
  const url = endpointUrlOf(config)
  if (!url) return
  await assertHostPermission(parseHttpEndpoint(url, config.engine.provider !== 'custom'))
}

/**
 * 路由已预处理文本：BYOK 单发（失败即抛）；免费链冷却降级；
 * supportsBatch 且 batch.enabled 走 BatchQueue（批失败逐条 engine.translate 兜底）。
 * config 为有效配置（AI + 上下文时已是 withPageContext 注入版）；ctxSig 为上下文
 * 签名，混入批队列 key——system prompt 不同的页面不可混入同一批。
 */
async function routePrepared(
  prepared: string,
  from: string,
  to: string,
  config: Config,
  glossarySig: string,
  ctxSig?: string,
  options: Pick<TranslateOptions, 'exactProvider' | 'immediate' | 'scope' | 'signal'> = {},
): Promise<EngineResult> {
  const ctx: EngineContext = { config }
  const engine = resolveEngine(config.engine.provider, ctx)
  if (engine.kind === 'free' && options.exactProvider) {
    return request(config, signal => engine.translate(prepared, from, to, ctx, signal), options.immediate, options.signal)
  }
  if (engine.kind === 'free') {
    return translateFreeChain(prepared, from, to, config, engine, options)
  }
  await assertEndpointPermission(config)
  if (engine.supportsBatch && config.batch.enabled) {
    // 队列 key 带术语表签名 + 上下文签名：system prompt 内容不同批不可混排
    const queueKey =
      (options.scope === 'youtube' ? 'youtube|' : '') +
      `${engine.id}|${from}|${to}|${glossarySig}` +
      (ctxSig ? `|${textHash(ctxSig)}` : '')
    const queue = getBatchQueue(
      queueKey,
      (texts, immediate) => request(config, signal => engine.translateBatch!(texts, from, to, ctx, signal), immediate),
      {
        intervalMs: config.batch.intervalMs,
        maxTexts: config.batch.maxTexts,
        maxChars: config.batch.maxChars,
        concurrency: normalizeConcurrency(config.batch.concurrency),
      },
      {
        fallbackSingles: (t, immediate) => request(config, signal => engine.translate(t, from, to, ctx, signal), immediate).then(r => r.text),
        configuration: `${await translationIdentity(config)}|${JSON.stringify(config.batch)}`,
      },
    )
    const text = await queue.addTask(prepared, options.immediate)
    return { text }
  }
  return request(config, signal => engine.translate(prepared, from, to, ctx, signal), options.immediate, options.signal)
}

// ── 对外入口 ────────────────────────────────────────────────────────────────

/**
 * 单条翻译（消息 kind:'translate' 的管线实现，契约 §7）。
 * cache 命中直接返回，不请求引擎。
 */
export async function translate(
  text: string,
  opts: TranslateOptions,
  config: Config,
): Promise<EngineResult> {
  opts.signal?.throwIfAborted()
  const from = opts.sourceLang ?? config.general.sourceLang ?? 'auto'
  const to = opts.targetLang
  const glossary = await activeGlossary(config)
  const context = effectiveContext(opts, config.engine.provider)
  const namespace = await cacheNamespace(config, glossary.signature, context, opts.exactProvider)
  // Page chunks used to be masked separately; do not reuse their incomplete results.
  if (opts.scope === 'page') namespace.engine += ':page2'
  if (opts.scope === 'text') namespace.engine += ':text1'
  const key = cacheKey({ ...namespace, from, to, text })
  const cached = await cacheGet(key)
  if (!opts.bypassCache && cached !== undefined) return { text: cached }

  const prep = prepare(text, config, glossary.matcher)
  const effConfig = context ? withPageContext(config, maskOutbound(context, config)) : config
  const parts = opts.scope === 'page' || opts.scope === 'text' ? splitPreparedText(prep.text, 1500) : [prep.text]
  const output: string[] = []
  let detectedLang: string | undefined
  for (const part of parts) {
    opts.signal?.throwIfAborted()
    const routed = await routePrepared(part, from, to, effConfig, glossary.signature, context, opts)
    opts.signal?.throwIfAborted()
    detectedLang ??= routed.detectedLang
    output.push(routed.text)
  }
  const restored = restorePrepared(prep, output.join('\n'))
  await cacheSet(key, restored)
  return { text: restored, detectedLang }
}

/** Split after masking and glossary substitution; never cut through a protected token. */
export function splitPreparedText(text: string, limit: number): string[] {
  if (limit < 1) throw new RangeError('Chunk size must be positive')
  const ranges = Array.from(text.matchAll(/__PII_[A-Z]+_\d+__|__GLOSSARY_\d+__|<\/?a\d+>|\{\{\d+\}\}/g), match => ({ start: match.index, end: match.index + match[0].length }))
  const output: string[] = []
  let start = 0, range = 0
  while (start < text.length) {
    // Limit the lookahead work as well as the resulting request size.
    let end = start + splitLongText(text.slice(start, start + limit * 2), limit)[0].length
    while (range < ranges.length && ranges[range].end <= end) range++
    if (range < ranges.length && ranges[range].start < end) end = ranges[range].start > start ? ranges[range].start : ranges[range].end
    const left = text.charCodeAt(end - 1), right = text.charCodeAt(end)
    if (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff) end = end - 1 > start ? end - 1 : end + 1
    output.push(text.slice(start, end))
    start = end
  }
  return output
}

/** 批量入口（消息 kind:'translateBatch'）：逐条 cache 查/预处理，能聚合则一批送 translateBatch 再逐条逆序还原，否则逐条走 translate 管线。 */
export async function translateTexts(
  texts: string[],
  opts: TranslateOptions,
  config: Config,
): Promise<string[]> {
  const from = opts.sourceLang ?? config.general.sourceLang ?? 'auto'
  const to = opts.targetLang
  const glossary = await activeGlossary(config)
  const context = effectiveContext(opts, config.engine.provider)
  const namespace = await cacheNamespace(config, glossary.signature, context)
  const effConfig = context ? withPageContext(config, maskOutbound(context, config)) : config
  const engine = resolveEngine(config.engine.provider, { config: effConfig })
  const results: string[] = new Array<string>(texts.length)
  const preps: Array<Prepared | undefined> = new Array<Prepared | undefined>(texts.length)
  const keys: string[] = []
  const pendingIdx: number[] = []

  for (let i = 0; i < texts.length; i++) {
    const key = cacheKey({ ...namespace, from, to, text: texts[i] })
    keys.push(key)
    const cached = await cacheGet(key)
    if (cached !== undefined) {
      results[i] = cached
      continue
    }
    preps[i] = prepare(texts[i], config, glossary.matcher)
    pendingIdx.push(i)
  }
  if (pendingIdx.length === 0) return results

  const writeBack = async (i: number, restored: string): Promise<void> => {
    results[i] = restored
    await cacheSet(keys[i], restored)
  }

  if (engine.supportsBatch && config.batch.enabled) {
    await assertEndpointPermission(effConfig)
    const preparedTexts = pendingIdx.map((i) => (preps[i] as Prepared).text)
    let outs: string[]
    try {
      outs = await request(effConfig, signal => engine.translateBatch!(preparedTexts, from, to, { config: effConfig }, signal))
    } catch (error) {
      if (!(error instanceof BatchFormatError)) throw error
      // Only malformed successful batch responses may fall back; all singles share actual network slots.
      outs = new Array<string>(preparedTexts.length)
      let cursor = 0
      let failed = false
      let failure: unknown
      const concurrency = normalizeConcurrency(config.batch.concurrency)
      await Promise.all(Array.from({ length: Math.min(concurrency, preparedTexts.length) }, async () => {
        while (!failed && cursor < preparedTexts.length) {
          const index = cursor++
          try {
            outs[index] = (await request(effConfig, signal => engine.translate(preparedTexts[index], from, to, { config: effConfig }, signal))).text
          } catch (error) { failed = true; failure = error }
        }
      }))
      if (failed) throw failure
    }
    for (let k = 0; k < pendingIdx.length; k++) {
      const i = pendingIdx[k]
      const prep = preps[i] as Prepared
      await writeBack(i, restorePrepared(prep, outs[k] ?? prep.text))
    }
    return results
  }

  await Promise.all(
    pendingIdx.map(async (i) => {
      const prep = preps[i] as Prepared
      const routed = await routePrepared(prep.text, from, to, effConfig, glossary.signature, context)
      await writeBack(i, restorePrepared(prep, routed.text))
    }),
  )
  return results
}

/**
 * 语种检测：优先 google 引擎 auto 检测取 detectedLang；失败回退 detectPageLang 式
 * 正文推断（对 text 做文字占比统计，ja → zh → ko → ru → ar → 拉丁 顺序）。
 */
export async function detectLang(text: string, config: Config): Promise<string | undefined> {
  try {
    const googleConfig = { ...config, engine: { ...config.engine, provider: 'google' } }
    const res = await request(googleConfig, signal => ENGINES.google.translate(maskOutbound(text, config), 'auto', config.general.targetLang, { config: googleConfig }, signal))
    if (res.detectedLang) return res.detectedLang
  } catch {
    // 网络失败 → 本地推断
  }
  const s = scriptStats(text.slice(0, 1000))
  if (s.total < 4) return undefined
  const ratio = (n: number) => n / s.total
  if (s.kana > 0 && (ratio(s.kana) > 0.05 || ratio(s.cjk) > 0.2)) return 'ja'
  if (ratio(s.cjk) > 0.2) return 'zh-CN'
  if (ratio(s.hangul) > 0.2) return 'ko'
  if (ratio(s.cyrillic) > 0.2) return 'ru'
  if (ratio(s.arabic) > 0.2) return 'ar'
  if (ratio(s.latin) > 0.2) return 'en'
  return undefined
}

// ── AI 阅读辅助（FluentRead 四动作）──────────────────────────────────────────

export type AiAssistAction = 'meaning' | 'grammar' | 'usage' | 'practice'

const AI_ASSIST_PROMPTS: Record<AiAssistAction, (target: string) => string> = {
  meaning: (t) =>
    `You are a bilingual dictionary assistant. The user provides a single word or short phrase. ` +
    `Respond in ${t} with exactly three sections:\n` +
    `1. 释义：简明释义（${t}）\n` +
    `2. 词性：词性标注（如 n. / v. / adj. / adv. / phr.）\n` +
    `3. 例句：两条双语例句（原文 + ${t} 译文）`,
  grammar: (t) =>
    `You are a grammar analyzer. Analyze the user's sentence and respond in ${t}. ` +
    `Start with a Markdown table with exactly these four columns: Text | POS | Role | Meaning — ` +
    `one row per word or phrase (Text=原文片段, POS=词性, Role=句法成分如主语/谓语/宾语/状语, Meaning=${t} 释义), ` +
    `then a one-line summary of the overall sentence pattern.`,
  usage: (t) =>
    `You are a usage guide. For the user's word or phrase, respond in ${t} covering: ` +
    `常见搭配（collocations）、语法模式（介词/从句/时态要求）、语域与使用注意；每点配一个简短例句。`,
  practice: (t) =>
    `You are a language exercise generator. Based on the user's text, create exactly 3 practice exercises ` +
    `(fill-in-the-blank / translation / error-correction, whichever fits). Respond in ${t}. ` +
    `Number them 1-3 and append an answer key at the end.`,
}

const AI_PROVIDER_ERROR = '请先在设置页配置 AI 引擎'

/**
 * AI 兼容端点解析（aiAssist / aiChat 共用）：
 * - openai/deepseek：各自 config 段的 endpoint/model，key 共用 keys.openai
 * - foxmori：固定端点 FOXMORI_ENDPOINT，key 走 keys.foxmori，model 走 engine.foxmori.model
 * - custom:<id>：endpoint/model/apiKey 均取 config.engine.customEngines 里的 entry
 * 非 AI provider、缺 key、或 custom 条目缺失时抛配置引导错误。
 * claude/gemini 为原生协议引擎，阅读辅助的 OpenAI 兼容通道暂不支持（同旧行为抛引导错误）。
 */
export function resolveAiEndpoint(config: Config): { base: string; model: string; apiKey: string } {
  const provider = config.engine.provider
  if (!isAiProvider(provider)) throw new Error(AI_PROVIDER_ERROR)
  if (provider === 'openai' || provider === 'deepseek') {
    if (!config.engine.keys.openai.trim()) throw new Error(AI_PROVIDER_ERROR)
    const ep = provider === 'deepseek' ? config.engine.deepseek : config.engine.openai
    const fallback =
      provider === 'deepseek' ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1'
    return {
      base: (ep.endpoint || fallback).replace(/\/+$/, ''),
      model: ep.model,
      apiKey: config.engine.keys.openai,
    }
  }
  if (provider === 'foxmori') {
    if (!config.engine.keys.foxmori.trim() || !config.engine.foxmori.model.trim()) throw new Error(AI_PROVIDER_ERROR)
    return {
      base: FOXMORI_ENDPOINT,
      model: config.engine.foxmori.model,
      apiKey: config.engine.keys.foxmori,
    }
  }
  if (provider.startsWith('custom:')) {
    const entry = config.engine.customEngines.find((e) => e.id === provider.slice('custom:'.length))
    if (!entry || !entry.endpoint.trim() || !entry.apiKey.trim()) throw new Error(AI_PROVIDER_ERROR)
    return {
      base: entry.endpoint.replace(/\/+$/, ''),
      model: entry.model,
      apiKey: entry.apiKey,
    }
  }
  // claude / gemini：原生协议，无 OpenAI 兼容端点可解析
  throw new Error(AI_PROVIDER_ERROR)
}

interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 非流式 chat/completions 请求（aiAssist / aiChat 共用）。 */
async function postChatCompletion(
  config: Config,
  messages: ChatCompletionMessage[],
  temperature: number,
  logPrefix: string,
): Promise<string> {
  const { base, model, apiKey } = resolveAiEndpoint(config)
  await assertEndpointPermission(config)
  return request(config, async signal => {
    const res = await getFetch()(`${base}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model, temperature, stream: false, messages }),
    })
    if (!res.ok) throw httpError(logPrefix, res)
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>
      error?: { message?: string }
    }
    if (data.error?.message) throw new Error(`${logPrefix}: ${data.error.message}`)
    const content = data.choices?.[0]?.message?.content
    if (typeof content !== 'string') throw new Error(`${logPrefix}: unexpected response shape`)
    return content.trim()
  }, true)
}

/**
 * 组装 aiAssist 的 user 消息（导出供单测验证 prompt 要素）。
 * 有上下文时前置 `<context>` 块并声明"仅供理解，不要翻译"，防模型把上下文当待译文本。
 */
export function buildAssistUserMessage(text: string, context?: string): string {
  const ctx = context?.trim()
  if (!ctx) return text
  return (
    'The following context comes from the page around the selected text. ' +
    'It is provided for comprehension only — do not translate it (以下上下文仅供理解，不要翻译):\n' +
    `<context>\n${ctx}\n</context>\n\n${text}`
  )
}

/**
 * AI 阅读辅助：用当前 AI provider 的 OpenAI 兼容配置（见 resolveAiEndpoint）
 * 发一次非流式 chat/completions 请求。provider 非 AI 引擎（isAiProvider=false）
 * 或未配置 key 时抛配置引导错误。context 为选中内容所在段落上下文（可选）。
 */
export async function aiAssist(
  action: AiAssistAction,
  text: string,
  targetLang: string,
  config: Config,
  context?: string,
): Promise<string> {
  const system = AI_ASSIST_PROMPTS[action](langName(targetLang, 'en'))
  return postChatCompletion(
    config,
    [
      { role: 'system', content: system },
      { role: 'user', content: maskOutbound(buildAssistUserMessage(text, context), config) },
    ],
    0.1,
    'aiAssist',
  )
}

/** 多轮追问的 system prompt：延续首轮解析的语境与语言。 */
const AI_CHAT_SYSTEM =
  'You are a reading assistant inside a translation browser extension. ' +
  'The user is studying a selected word, phrase or sentence from a web page; the first user message ' +
  'carries the selection, its page context and the initial analysis request. ' +
  'Answer follow-up questions about meaning, grammar, usage or practice concisely and accurately, ' +
  'in the language requested by the conversation.'

/**
 * AI 阅读卡片多轮追问（重灾区 #5）：messages 为 content 侧维护的完整对话历史
 * （首条 user = 选中内容+上下文+初始问题，assistant = 首轮回答，之后交替），
 * 前置阅读助手 system prompt 后整体发送，非流式返回本轮回答。
 */
export async function aiChat(messages: AiChatMessage[], config: Config): Promise<string> {
  if (messages.length === 0) throw new Error('aiChat: empty messages')
  return postChatCompletion(
    config,
    [{ role: 'system', content: AI_CHAT_SYSTEM }, ...messages.map(message => ({ ...message, content: maskOutbound(message.content, config) }))],
    0.3,
    'aiChat',
  )
}
