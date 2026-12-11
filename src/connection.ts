/*
 * 一條 SSE 連線（規格：SPEC.md 的 CON）。
 * 只管「連上、逾時、斷線重連」：不知道分頁，也不解讀事件的內容。
 * 用 fetch 而不是 EventSource：才能用 POST、自訂 header（Authorization），也才能自己決定什麼時候重連。
 */
import {createBackoff, type IBackoffOptions} from './backoff';
import {createEmitter} from './emitter';
import {createSseParser} from './parser';
import type {INetwork, ISseError, ISseEvent, ISseRequest, TOff, TSseErrorKind, TSseRequestSource, TSseStatus} from './types';

export interface ISseConnectionOptions {
    /** 請求的內容，或每次嘗試都呼叫一次的函式（CON-001、CON-002） */
    request: TSseRequestSource;
    /** 收到這個類型的事件才算連上（CON-004）；沒設則回應 2xx 就算 */
    readyEvent?: string;
    /** 有 `event` 欄位但沒有 `data` 的區塊也當成事件（PAR-005）；預設否 */
    emitEmptyEvents?: boolean;
    /** 連線逾時（毫秒，CON-005），預設 20000；0 是不限 */
    openTimeoutMs?: number;
    /** 靜默逾時（毫秒，CON-006），預設 0（不檢查） */
    idleTimeoutMs?: number;
    /** 連上後維持多久才把連續失敗的次數歸零（毫秒，CON-009），預設 5000 */
    stableMs?: number;
    /** 重試的延遲與次數（BKF） */
    backoff?: IBackoffOptions;
    /** 這個錯誤要不要重試（CON-008）；預設全部重試（`request` 回 null 除外） */
    retryOn?: (error: ISseError) => boolean;
    /** 最後一個事件 id 的初始值（CON-010） */
    lastEventId?: string;
    /** 預設用全域的 `fetch` */
    fetch?: typeof fetch;
    /** 裝置的連線狀態（CON-012）；預設取自 `navigator.onLine` 與 `online` 事件 */
    network?: INetwork;
}

export interface ISseConnection {
    /** 目前的狀態 */
    readonly status: TSseStatus;
    /** 收過的最後一個事件的 id（CON-010） */
    readonly lastEventId: string;
    /** 開始連線（CON-001） */
    start: () => void;
    /** 立刻重新連線，連續失敗的次數歸零（CON-014） */
    reconnect: () => void;
    /** 關閉（CON-013）。關閉後這個物件不能再用 */
    close: () => void;
    /**
     * 訂閱伺服器送來的事件
     * @param listener 每個事件呼叫一次
     */
    onEvent: (listener: (event: ISseEvent) => void) => TOff;
    /**
     * 訂閱狀態的改變
     * @param listener 狀態改變時呼叫
     */
    onStatus: (listener: (status: TSseStatus) => void) => TOff;
    /**
     * 訂閱嘗試的失敗（CON-008）
     * @param listener 每次失敗呼叫一次
     */
    onError: (listener: (error: ISseError) => void) => TOff;
}

export const DEFAULT_OPEN_TIMEOUT_MS = 20000;
export const DEFAULT_STABLE_MS = 5000;

/** 一次嘗試 */
interface IRun {
    controller: AbortController;
    isOpen: boolean;
    /** 中止請求並取消這次嘗試的計時 */
    dispose: () => void;
    /** 收到資料時呼叫：重新計算靜默逾時 */
    touch: () => void;
    /** 這次嘗試連上了 */
    markOpen: () => void;
}

/** 預設的連線狀態來源：瀏覽器的 `navigator.onLine` 與 `online` 事件；沒有這些的環境一律當成連線中 */
const browserNetwork = (): INetwork => ({
    isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
    onOnline: (listener) => {
        if (typeof addEventListener !== 'function') return () => undefined;
        addEventListener('online', listener);
        return () => removeEventListener('online', listener);
    },
});

/**
 * 例外的說明文字
 * @param cause 例外
 */
const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * 沒給就用預設值
 * @param value 呼叫端給的值
 * @param fallback 預設值
 */
const orDefault = (value: number | undefined, fallback: number): number => (value === undefined ? fallback : value);

/**
 * 組出請求的 header：預設的 Accept → 呼叫端給的 → Last-Event-ID（呼叫端沒給才補）
 * @param request 請求的內容
 * @param lastEventId 最後一個事件的 id
 */
const buildHeaders = (request: ISseRequest, lastEventId: string): Headers => {
    const headers = new Headers({Accept: 'text/event-stream'});
    const given = request.headers || {};
    Object.keys(given).forEach((name) => headers.set(name, given[name]));

    if (lastEventId !== '' && !headers.has('Last-Event-ID')) {
        try {
            headers.set('Last-Event-ID', lastEventId);
        } catch {
            // id 含有 header 不能放的字元：不帶，照常連線
        }
    }
    return headers;
};

/**
 * 建立一條連線。建立時不發請求，`start()` 才開始
 * @param options 選項
 */
export const createSseConnection = (options: ISseConnectionOptions): ISseConnection => {
    const network = options.network || browserNetwork();
    const backoff = createBackoff(options.backoff);
    const openTimeoutMs = orDefault(options.openTimeoutMs, DEFAULT_OPEN_TIMEOUT_MS);
    const idleTimeoutMs = orDefault(options.idleTimeoutMs, 0);
    const stableMs = orDefault(options.stableMs, DEFAULT_STABLE_MS);
    const readyEvent = options.readyEvent;

    const events = createEmitter<ISseEvent>();
    const statuses = createEmitter<TSseStatus>();
    const errors = createEmitter<ISseError>();

    let status: TSseStatus = 'idle';
    let lastEventId = options.lastEventId || '';
    let lastError: ISseError | null = null;
    /** 連續失敗的次數（CON-009 歸零） */
    let failures = 0;
    /** 進行中的嘗試；沒有則 null */
    let current: IRun | null = null;
    /** 取消等重試時的計時與 online 訂閱 */
    let cancelWait: (() => void) | null = null;

    /**
     * 改變狀態並通知（沒變就不通知，CON-016）
     * @param next 新的狀態
     */
    const setStatus = (next: TSseStatus): void => {
        if (status === next) return;
        status = next;
        statuses.emit(next);
    };

    /** 結束進行中的嘗試：中止請求、取消它的計時 */
    const endRun = (): void => {
        const run = current;
        current = null;
        if (run) run.dispose();
    };

    /** 取消等重試 */
    const endWait = (): void => {
        const cancel = cancelWait;
        cancelWait = null;
        if (cancel) cancel();
    };

    /**
     * 排定下一次嘗試（CON-008、CON-012）
     * @param delayMs 多久之後
     */
    const scheduleRetry = (delayMs: number): void => {
        const retryNow = (): void => {
            endWait();
            connect();
        };
        const timer = setTimeout(() => {
            // 離線：留在 waiting，等恢復連線的通知
            if (network.isOnline()) retryNow();
        }, delayMs);
        const offOnline = network.onOnline(retryNow);

        cancelWait = () => {
            clearTimeout(timer);
            offOnline();
        };
    };

    /**
     * 一次嘗試失敗（CON-008）。不是進行中的那一次（已被取代或已關閉）就不理
     * @param run 失敗的那一次嘗試
     * @param kind 原因
     * @param message 說明
     * @param extra 狀態碼、原始的例外
     */
    const fail = (run: IRun, kind: TSseErrorKind, message: string, extra: {status?: number; cause?: unknown} = {}): void => {
        if (current !== run) return;
        endRun();
        failures += 1;

        const draft: ISseError = {kind, message, ...extra, attempt: failures, willRetry: false, delayMs: null};
        const canRetry = kind !== 'declined' && (!options.retryOn || options.retryOn(draft));
        const delayMs = canRetry ? backoff.next() : null;
        const error: ISseError = {...draft, willRetry: delayMs !== null, delayMs};
        lastError = error;

        if (delayMs === null) {
            setStatus('failed');
        } else {
            setStatus('waiting');
            scheduleRetry(delayMs);
        }
        errors.emit(error);
    };

    /**
     * 發出請求並讀串流，直到這次嘗試結束
     * @param run 這次嘗試
     */
    const pump = async (run: IRun): Promise<void> => {
        const {signal} = run.controller;

        let request: ISseRequest | null;
        try {
            request = typeof options.request === 'function'
                ? await options.request({attempt: failures + 1, lastError, lastEventId, signal})
                : options.request;
        } catch (cause) {
            fail(run, 'request', messageOf(cause), {cause});
            return;
        }
        if (current !== run) return;
        if (!request) {
            fail(run, 'declined', 'request() returned null');
            return;
        }

        let response: Response;
        try {
            const fetchImpl = options.fetch || fetch;
            response = await fetchImpl(request.url, {
                method: request.method || 'GET',
                headers: buildHeaders(request, lastEventId),
                body: request.body,
                credentials: request.credentials,
                signal,
            });
        } catch (cause) {
            fail(run, 'network', messageOf(cause), {cause});
            return;
        }
        if (current !== run) return;
        if (!response.ok) {
            fail(run, 'http', `HTTP ${response.status}`, {status: response.status});
            return;
        }
        if (!response.body) {
            fail(run, 'network', 'response has no body');
            return;
        }

        if (readyEvent === undefined) run.markOpen();

        const parser = createSseParser({
            onEvent: (event) => {
                // 監聽函式裡關閉或重連之後，同一段資料裡後面的事件不再交出（CON-013、CON-015）
                if (current !== run) return;
                lastEventId = event.id;
                if (readyEvent !== undefined && event.type === readyEvent) run.markOpen();
                events.emit(event);
            },
            onRetry: (ms) => backoff.setBaseDelay(ms),
        }, {lastEventId, emitEmptyEvents: options.emitEmptyEvents});

        const reader = response.body.getReader();
        // stream: true：多位元組的字被切在兩段之間時，等下一段到了再解
        const decoder = new TextDecoder();
        try {
            for (;;) {
                const {done, value} = await reader.read();
                if (current !== run) return;
                if (done) break;
                run.touch();
                if (value) parser.feed(decoder.decode(value, {stream: true}));
                if (current !== run) return;
            }
        } catch (cause) {
            fail(run, 'network', messageOf(cause), {cause});
            return;
        }
        fail(run, 'ended', 'stream ended');
    };

    /** 開始一次新的嘗試（CON-015：呼叫前上一次已經結束） */
    function connect(): void {
        const controller = new AbortController();
        let openTimer: ReturnType<typeof setTimeout> | undefined;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let stableTimer: ReturnType<typeof setTimeout> | undefined;

        const run: IRun = {
            controller,
            isOpen: false,
            dispose: () => {
                clearTimeout(openTimer);
                clearTimeout(idleTimer);
                clearTimeout(stableTimer);
                controller.abort();
            },
            touch: () => {
                if (idleTimeoutMs <= 0 || !run.isOpen) return;
                clearTimeout(idleTimer);
                idleTimer = setTimeout(() => fail(run, 'idle', `no data for ${idleTimeoutMs}ms`), idleTimeoutMs);
            },
            markOpen: () => {
                if (run.isOpen || current !== run) return;
                run.isOpen = true;
                clearTimeout(openTimer);
                stableTimer = setTimeout(() => {
                    failures = 0;
                    lastError = null;
                    backoff.reset();
                }, stableMs);
                setStatus('open');
                run.touch();
            },
        };

        current = run;
        if (openTimeoutMs > 0) {
            openTimer = setTimeout(() => fail(run, 'timeout', `not connected within ${openTimeoutMs}ms`), openTimeoutMs);
        }
        setStatus('connecting');
        void pump(run);
    }

    return {
        get status(): TSseStatus {
            return status;
        },
        get lastEventId(): string {
            return lastEventId;
        },
        start(): void {
            if (status !== 'idle') return;
            connect();
        },
        reconnect(): void {
            if (status === 'idle' || status === 'closed') return;
            endRun();
            endWait();
            failures = 0;
            lastError = null;
            backoff.reset();
            connect();
        },
        close(): void {
            if (status === 'closed') return;
            endRun();
            endWait();
            setStatus('closed');
            events.clear();
            statuses.clear();
            errors.clear();
        },
        onEvent: events.on,
        onStatus: statuses.on,
        onError: errors.on,
    };
};
