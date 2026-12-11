import {describe, expect, it} from 'vitest';

import {createBackoff} from './backoff';

describe('退避（BKF）', () => {
    it('BKF-001 延遲是 min(base × 2ⁿ, max)，預設 1000 與 32000', () => {
        const backoff = createBackoff({jitter: 0});

        expect([0, 1, 2, 3, 4, 5, 6, 7].map(() => backoff.next())).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 32000, 32000]);
    });

    it('BKF-001 加上延遲的 0～jitter 倍的隨機量，取整數', () => {
        const lowest = createBackoff({baseDelayMs: 1000, jitter: 0.1, random: () => 0});
        const highest = createBackoff({baseDelayMs: 1000, jitter: 0.1, random: () => 0.999});
        const odd = createBackoff({baseDelayMs: 333, jitter: 0.1, random: () => 0.5});

        expect(lowest.next()).toBe(1000);
        expect(highest.next()).toBe(1099);
        expect(odd.next()).toBe(349);
    });

    it('BKF-001 預設的 jitter 是 0.1', () => {
        const backoff = createBackoff({random: () => 0.5});

        expect(backoff.next()).toBe(1050);
    });

    it('BKF-002 連續給出 maxRetries 次之後回 null，預設 10 次', () => {
        const backoff = createBackoff({jitter: 0});
        const delays = Array.from({length: 12}, () => backoff.next());

        expect(delays.slice(0, 10).every((delay) => typeof delay === 'number')).toBe(true);
        expect(delays.slice(10)).toEqual([null, null]);
        expect(backoff.retries).toBe(10);
    });

    it('BKF-002 reset() 之後從第 0 次重新算', () => {
        const backoff = createBackoff({jitter: 0, maxRetries: 2});

        expect([backoff.next(), backoff.next(), backoff.next()]).toEqual([1000, 2000, null]);
        backoff.reset();
        expect(backoff.retries).toBe(0);
        expect(backoff.next()).toBe(1000);
    });

    it('BKF-002 maxRetries 可以是 Infinity；0 是完全不重試', () => {
        const endless = createBackoff({jitter: 0, maxRetries: Infinity, maxDelayMs: 4000});
        const never = createBackoff({maxRetries: 0});

        expect(Array.from({length: 100}, () => endless.next()).pop()).toBe(4000);
        expect(never.next()).toBeNull();
    });

    it('BKF-003 setBaseDelay 改寫基礎延遲，仍受 maxDelayMs 限制，reset() 不會改回來', () => {
        const backoff = createBackoff({jitter: 0, maxDelayMs: 5000});

        backoff.setBaseDelay(3000);
        expect([backoff.next(), backoff.next()]).toEqual([3000, 5000]);
        backoff.reset();
        expect(backoff.next()).toBe(3000);
    });
});
