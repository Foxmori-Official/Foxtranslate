/** Shared by settings, page admission and the account-wide network limiter. */
export const TRANSLATION_CONCURRENCY = { min: 1, max: 8, default: 3 } as const
/** Free services use a fixed request window, independent of the user's account settings. */
export const FREE_ENGINE_CONCURRENCY = 64
export const TEXT_TRANSLATION_MAX_CHARS = 20_000
export const BATCH_MAX_TEXTS = { min: 1, max: 32, default: 8 } as const

function boundedInteger(value: number, limits: { min: number; max: number; default: number }): number {
  return Number.isFinite(value)
    ? Math.min(limits.max, Math.max(limits.min, Math.floor(value)))
    : limits.default
}

export const normalizeConcurrency = (value: number): number => boundedInteger(value, TRANSLATION_CONCURRENCY)
export const normalizeBatchMaxTexts = (value: number): number => boundedInteger(value, BATCH_MAX_TEXTS)
