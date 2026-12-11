/*
 * 指數退避（規格：SPEC.md 的 BKF）。
 * 只管「下一次要等多久、還能不能重試」：不計時，也不知道連線。
 */

export interface IBackoffOptions {
    /** 第 0 次重試的延遲（毫秒），預設 1000 */
    baseDelayMs?: number;
    /** 延遲的上限（毫秒，加隨機量之前），預設 32000 */
    maxDelayMs?: number;
    /** 隨機量的比例（0～1），預設 0.1：避免很多用戶端在同一刻一起重連 */
    jitter?: number;
    /** 連續重試的次數上限，預設 10；`Infinity` 是不設限，0 是不重試 */
    maxRetries?: number;
    /** 亂數的來源（0 以上、小於 1），預設 `Math.random` */
    random?: () => number;
}

export interface IBackoff {
    /** 已經給出幾次延遲（上一次 `reset()` 之後） */
    readonly retries: number;
    /** 下一次重試要等多久（毫秒）；次數用完回 null */
    next: () => number | null;
    /** 次數歸零 */
    reset: () => void;
    /**
     * 改寫基礎延遲（BKF-003）
     * @param ms 新的基礎延遲（毫秒）
     */
    setBaseDelay: (ms: number) => void;
}

export const DEFAULT_BASE_DELAY_MS = 1000;
export const DEFAULT_MAX_DELAY_MS = 32000;
export const DEFAULT_JITTER = 0.1;
export const DEFAULT_MAX_RETRIES = 10;

/**
 * 沒給就用預設值
 * @param value 呼叫端給的值
 * @param fallback 預設值
 */
const orDefault = (value: number | undefined, fallback: number): number => (value === undefined ? fallback : value);

/**
 * 建立退避的計數器
 * @param options 選項
 */
export const createBackoff = (options: IBackoffOptions = {}): IBackoff => {
    const maxDelayMs = orDefault(options.maxDelayMs, DEFAULT_MAX_DELAY_MS);
    const jitter = orDefault(options.jitter, DEFAULT_JITTER);
    const maxRetries = orDefault(options.maxRetries, DEFAULT_MAX_RETRIES);
    const random = options.random || Math.random;

    let baseDelayMs = orDefault(options.baseDelayMs, DEFAULT_BASE_DELAY_MS);
    let retries = 0;

    return {
        get retries(): number {
            return retries;
        },
        next(): number | null {
            if (retries >= maxRetries) return null;

            const capped = Math.min(baseDelayMs * Math.pow(2, retries), maxDelayMs);
            retries += 1;
            return Math.floor(capped + capped * jitter * random());
        },
        reset(): void {
            retries = 0;
        },
        setBaseDelay(ms: number): void {
            baseDelayMs = ms;
        },
    };
};
