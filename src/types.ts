/*
 * 對外的型別。這個檔案不 import 任何東西。
 */

/** 取消訂閱；重複呼叫無害 */
export type TOff = () => void;

/** 伺服器送來的一個事件 */
export interface ISseEvent {
    /** 事件的類型（`event:` 欄位）；沒有這個欄位時是 `message` */
    type: string;
    /** `data:` 欄位的內容，多行以 `\n` 相接。原樣交出、不解析 */
    data: string;
    /** 到這個事件為止最後一個 `id:`；伺服器沒給過就是空字串 */
    id: string;
}

/**
 * 連線的狀態
 * - `idle`：還沒 `start()`
 * - `connecting`：嘗試中（共用連線的跟隨者：還不知道領導者的狀態）
 * - `open`：連上了
 * - `waiting`：上一次嘗試失敗，等著重試
 * - `failed`：不再自動重試（次數用完、`retryOn` 拒絕、`request` 回 null）；`reconnect()` 可以再開始
 * - `closed`：已經 `close()`，終點
 */
export type TSseStatus = 'idle' | 'connecting' | 'open' | 'waiting' | 'failed' | 'closed';

/**
 * 一次嘗試失敗的原因
 * - `declined`：`request` 回 null（呼叫端決定不連）
 * - `request`：`request` 丟出例外
 * - `network`：fetch 失敗、回應沒有 body、讀取串流時出錯
 * - `http`：回應不是 2xx
 * - `timeout`：在 `openTimeoutMs` 內沒連上
 * - `idle`：連上後超過 `idleTimeoutMs` 沒收到任何資料
 * - `ended`：連上後串流結束（伺服器關閉連線）
 */
export type TSseErrorKind = 'declined' | 'request' | 'network' | 'http' | 'timeout' | 'idle' | 'ended';

/** 一次嘗試的失敗 */
export interface ISseError {
    kind: TSseErrorKind;
    /** 給記錄用的說明（英文） */
    message: string;
    /** `kind` 是 `http` 時的狀態碼 */
    status?: number;
    /** 原始的例外（`request`、`network`） */
    cause?: unknown;
    /** 連續第幾次失敗（從 1 起算）；連上並穩定之後重新算 */
    attempt: number;
    /** 之後會不會自動重試 */
    willRetry: boolean;
    /** 多久之後重試（毫秒）；不重試時是 null */
    delayMs: number | null;
}

/** 一次請求的內容 */
export interface ISseRequest {
    url: string;
    /** 預設 `GET` */
    method?: string;
    /** 預設帶 `Accept: text/event-stream`；這裡給的優先 */
    headers?: Record<string, string>;
    body?: BodyInit | null;
    credentials?: RequestCredentials;
}

/** 決定請求時拿到的資訊 */
export interface ISseRequestContext {
    /** 第一次是 1；連續失敗 n 次之後的這一次是 n + 1。連上並穩定之後重新算 */
    attempt: number;
    /** 上一次失敗的原因；第一次嘗試與 `reconnect()` 之後是 null */
    lastError: ISseError | null;
    /** 收過的最後一個事件的 id；沒有就是空字串 */
    lastEventId: string;
    /** 這次嘗試被中止（逾時、`close()`、`reconnect()`）時觸發，可以拿去取消自己的請求 */
    signal: AbortSignal;
}

/**
 * 請求的來源：固定的物件，或每次嘗試都呼叫一次的函式。
 * 函式回 `null` 代表不要連（不重試）。
 */
export type TSseRequestSource =
    | ISseRequest
    | ((context: ISseRequestContext) => ISseRequest | null | Promise<ISseRequest | null>);

/** 裝置的連線狀態（預設取自 `navigator.onLine` 與 `online` 事件） */
export interface INetwork {
    /** 現在是不是連線中 */
    isOnline: () => boolean;
    /** 恢復連線時通知 */
    onOnline: (listener: () => void) => TOff;
}
