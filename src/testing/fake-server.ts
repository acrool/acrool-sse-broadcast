/*
 * 測試用的假伺服器（規格：SPEC.md 的 TST-001、TST-002）：一個可以交給 `fetch` 選項的函式，每次呼叫留下一筆 `IFakeCall`，
 * 由測試決定什麼時候回應、送什麼資料、什麼時候斷線。不使用真的 Response 與串流，時序完全由測試控制。
 */

type TReadResult = {done: boolean; value?: Uint8Array};

export interface IFakeCall {
    readonly url: string;
    readonly init: RequestInit;
    /** 請求的 header（不分大小寫） */
    readonly headers: Headers;
    /** 請求是不是被用戶端中止了 */
    readonly isAborted: boolean;
    /**
     * 回應
     * @param status 狀態碼，預設 200
     * @param hasBody 回應有沒有 body，預設有
     */
    respond: (status?: number, hasBody?: boolean) => void;
    /**
     * 送出一段文字（UTF-8）
     * @param text 內容
     */
    push: (text: string) => void;
    /**
     * 送出一段位元組
     * @param bytes 內容
     */
    pushBytes: (bytes: Uint8Array) => void;
    /** 伺服器正常結束串流 */
    end: () => void;
    /** 串流讀到一半出錯 */
    breakStream: () => void;
    /** fetch 本身失敗（連不上） */
    failFetch: () => void;
}

export interface IFakeServer {
    /** 交給 `fetch` 選項 */
    fetch: typeof fetch;
    /** 到目前為止的每一次請求 */
    calls: IFakeCall[];
    /** 最後一次請求 */
    readonly last: IFakeCall;
}

/** 與瀏覽器中止 fetch 時丟出的例外同名 */
const abortError = (): Error => {
    const error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    return error;
};

/** 建立假伺服器 */
export const createFakeServer = (): IFakeServer => {
    const calls: IFakeCall[] = [];

    const fetchImpl = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
        let isAborted = false;
        let failure: Error | null = null;
        const queue: TReadResult[] = [];
        let pendingRead: {resolve: (result: TReadResult) => void; reject: (error: Error) => void} | null = null;
        let settleResponse: {resolve: (response: Response) => void; reject: (error: Error) => void} | null = null;

        const promise = new Promise<Response>((resolve, reject) => {
            settleResponse = {resolve, reject};
        });
        // 被中止的請求沒有人接時，不要變成未處理的 rejection
        promise.catch(() => undefined);

        /**
         * 交出一筆讀取結果
         * @param result 讀取結果
         */
        const deliver = (result: TReadResult): void => {
            if (failure) return;
            if (pendingRead) {
                const {resolve} = pendingRead;
                pendingRead = null;
                resolve(result);
                return;
            }
            queue.push(result);
        };

        /**
         * 讓串流失敗：等待中與之後的讀取都丟出這個例外
         * @param error 例外
         */
        const fail = (error: Error): void => {
            if (failure) return;
            failure = error;
            if (pendingRead) {
                const {reject} = pendingRead;
                pendingRead = null;
                reject(error);
            }
        };

        const reader = {
            read: (): Promise<TReadResult> => {
                if (queue.length > 0) return Promise.resolve(queue.shift() as TReadResult);
                if (failure) return Promise.reject(failure);
                return new Promise<TReadResult>((resolve, reject) => {
                    pendingRead = {resolve, reject};
                });
            },
        };

        if (init.signal) {
            init.signal.addEventListener('abort', () => {
                isAborted = true;
                if (settleResponse) settleResponse.reject(abortError());
                fail(abortError());
            });
        }

        calls.push({
            url: String(input),
            init,
            headers: new Headers(init.headers),
            get isAborted(): boolean {
                return isAborted;
            },
            respond(status: number = 200, hasBody: boolean = true): void {
                if (!settleResponse) return;
                settleResponse.resolve({
                    ok: status >= 200 && status < 300,
                    status,
                    body: hasBody ? {getReader: () => reader} : null,
                } as unknown as Response);
            },
            push(text: string): void {
                deliver({done: false, value: new TextEncoder().encode(text)});
            },
            pushBytes(bytes: Uint8Array): void {
                deliver({done: false, value: bytes});
            },
            end(): void {
                deliver({done: true});
            },
            breakStream(): void {
                fail(new TypeError('network error'));
            },
            failFetch(): void {
                if (settleResponse) settleResponse.reject(new TypeError('Failed to fetch'));
            },
        });

        return promise;
    };

    return {
        fetch: fetchImpl as typeof fetch,
        calls,
        get last(): IFakeCall {
            return calls[calls.length - 1];
        },
    };
};

/** 讓排隊中的 Promise 回呼都跑完（不推進計時器） */
export const settle = async (): Promise<void> => {
    for (let round = 0; round < 30; round++) await Promise.resolve();
};
