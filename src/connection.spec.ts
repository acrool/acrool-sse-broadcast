import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {createSseConnection, type ISseConnection, type ISseConnectionOptions} from './connection';
import {createFakeNetwork, createFakeServer, type IFakeServer, settle} from './testing';
import type {ISseError, ISseEvent, ISseRequestContext, TSseStatus} from './types';

interface IHarness {
    server: IFakeServer;
    connection: ISseConnection;
    events: ISseEvent[];
    statuses: TSseStatus[];
    errors: ISseError[];
}

/**
 * 建立一條接在假伺服器上的連線，並記下它發出的事件、狀態與錯誤
 * @param options 蓋掉預設的選項（預設：固定網址、沒有隨機量）
 */
const setup = (options: Partial<ISseConnectionOptions> = {}): IHarness => {
    const server = createFakeServer();
    const connection = createSseConnection({
        request: {url: 'https://example.test/stream'},
        fetch: server.fetch,
        backoff: {jitter: 0},
        ...options,
    });
    const events: ISseEvent[] = [];
    const statuses: TSseStatus[] = [];
    const errors: ISseError[] = [];
    connection.onEvent((event) => events.push(event));
    connection.onStatus((status) => statuses.push(status));
    connection.onError((error) => errors.push(error));
    return {server, connection, events, statuses, errors};
};

/**
 * 推進假的時間，並讓過程中排隊的 Promise 跑完
 * @param ms 毫秒
 */
const advance = async (ms: number): Promise<void> => {
    await settle();
    vi.advanceTimersByTime(ms);
    await settle();
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('連線（CON）', () => {
    it('CON-001 start() 才發請求，重複呼叫無作用', async () => {
        const {server, connection, statuses} = setup();

        await settle();
        expect(server.calls.length).toBe(0);
        expect(connection.status).toBe('idle');

        connection.start();
        connection.start();
        await settle();

        expect(server.calls.length).toBe(1);
        expect(statuses).toEqual(['connecting']);
    });

    it('CON-001 預設 GET、帶 Accept: text/event-stream', async () => {
        const {server, connection} = setup();

        connection.start();
        await settle();

        expect(server.last.url).toBe('https://example.test/stream');
        expect(server.last.init.method).toBe('GET');
        expect(server.last.headers.get('accept')).toBe('text/event-stream');
    });

    it('CON-001 呼叫端給的 method、header、body、credentials 照用，header 優先', async () => {
        const {server, connection} = setup({
            request: {
                url: 'https://example.test/subscribe',
                method: 'POST',
                headers: {accept: 'application/x-custom', Authorization: 'Bearer token-1'},
                body: '{"a":1}',
                credentials: 'include',
            },
        });

        connection.start();
        await settle();

        expect(server.last.init.method).toBe('POST');
        expect(server.last.init.body).toBe('{"a":1}');
        expect(server.last.init.credentials).toBe('include');
        expect(server.last.headers.get('Accept')).toBe('application/x-custom');
        expect(server.last.headers.get('Authorization')).toBe('Bearer token-1');
    });

    it('CON-001 request 是函式時每一次嘗試都呼叫一次，可以是非同步的', async () => {
        const contexts: ISseRequestContext[] = [];
        const {server, connection} = setup({
            request: async (context) => {
                contexts.push(context);
                return {url: `https://example.test/stream?attempt=${context.attempt}`};
            },
        });

        connection.start();
        await settle();
        server.last.respond(500);
        await advance(1000);

        expect(server.calls.map((call) => call.url)).toEqual([
            'https://example.test/stream?attempt=1',
            'https://example.test/stream?attempt=2',
        ]);
        expect(contexts[0].lastError).toBeNull();
        expect(contexts[1].lastError).toMatchObject({kind: 'http', status: 500});
        expect(contexts[1].signal.aborted).toBe(false);
    });

    it('CON-002 request 回 null：不連線、不重試，狀態 failed', async () => {
        const {server, connection, errors, statuses} = setup({request: () => null});

        connection.start();
        await advance(60000);

        expect(server.calls.length).toBe(0);
        expect(statuses).toEqual(['connecting', 'failed']);
        expect(connection.status).toBe('failed');
        expect(errors).toEqual([expect.objectContaining({kind: 'declined', willRetry: false, delayMs: null})]);
    });

    it('CON-003 request 丟出例外是 request，帶著原始的例外', async () => {
        const cause = new Error('token service down');
        const {connection, errors} = setup({
            request: () => {
                throw cause;
            },
        });

        connection.start();
        await settle();

        expect(errors).toEqual([expect.objectContaining({kind: 'request', message: 'token service down', cause, willRetry: true})]);
    });

    it('CON-003 fetch 失敗、回應沒有 body 是 network', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.failFetch();
        await advance(1000);
        server.last.respond(200, false);
        await settle();

        expect(errors.map((error) => error.kind)).toEqual(['network', 'network']);
        expect(errors[0].cause).toBeInstanceOf(TypeError);
    });

    it('CON-003 回應不是 2xx 是 http，帶狀態碼', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.respond(403);
        await settle();

        expect(errors).toEqual([expect.objectContaining({kind: 'http', status: 403})]);
        expect(connection.status).toBe('waiting');
    });

    it('CON-004 沒設 readyEvent 時回應 2xx 就算連上', async () => {
        const {server, connection, statuses} = setup();

        connection.start();
        await settle();
        expect(connection.status).toBe('connecting');

        server.last.respond(200);
        await settle();

        expect(statuses).toEqual(['connecting', 'open']);
    });

    it('CON-004 設了 readyEvent 要收到那個事件才算連上，事件照樣交給監聽函式', async () => {
        const {server, connection, events} = setup({readyEvent: 'connected'});

        connection.start();
        await settle();
        server.last.respond(200);
        server.last.push('event: other\ndata: 1\n\n');
        await settle();
        expect(connection.status).toBe('connecting');

        server.last.push('event: connected\ndata: hi\n\n');
        await settle();

        expect(connection.status).toBe('open');
        expect(events.map((event) => event.type)).toEqual(['other', 'connected']);
    });

    it('CON-004 emitEmptyEvents 時，沒有 data 的 readyEvent 也算連上', async () => {
        const {server, connection} = setup({readyEvent: 'connected', emitEmptyEvents: true});

        connection.start();
        await settle();
        server.last.respond(200);
        server.last.push('event: connected\n\n');
        await settle();

        expect(connection.status).toBe('open');
    });

    it('CON-005 openTimeoutMs 內沒連上：中止請求、這次嘗試失敗，預設 20 秒', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await advance(19999);
        expect(server.last.isAborted).toBe(false);

        await advance(1);

        expect(server.calls[0].isAborted).toBe(true);
        expect(errors).toEqual([expect.objectContaining({kind: 'timeout', attempt: 1, willRetry: true})]);
        expect(connection.status).toBe('waiting');
    });

    it('CON-005 回應了但 readyEvent 沒來也算逾時；連上之後不再計時', async () => {
        const waiting = setup({readyEvent: 'connected', openTimeoutMs: 5000});
        waiting.connection.start();
        await settle();
        waiting.server.last.respond(200);
        await advance(5000);
        expect(waiting.errors.map((error) => error.kind)).toEqual(['timeout']);

        const opened = setup({openTimeoutMs: 5000});
        opened.connection.start();
        await settle();
        opened.server.last.respond(200);
        await advance(60000);
        expect(opened.errors).toEqual([]);
        expect(opened.connection.status).toBe('open');
    });

    it('CON-005 openTimeoutMs 是 0 時不限', async () => {
        const {server, connection, errors} = setup({openTimeoutMs: 0});

        connection.start();
        await advance(10 * 60 * 1000);

        expect(errors).toEqual([]);
        expect(server.last.isAborted).toBe(false);
        expect(connection.status).toBe('connecting');
    });

    it('CON-006 連上後超過 idleTimeoutMs 沒收到任何位元組：中止請求、這次嘗試失敗', async () => {
        const {server, connection, errors} = setup({idleTimeoutMs: 3000});

        connection.start();
        await settle();
        server.last.respond(200);
        await advance(2000);
        server.last.push(': ping\n\n');
        await advance(2999);
        expect(errors).toEqual([]);

        await advance(1);

        expect(server.calls[0].isAborted).toBe(true);
        expect(errors).toEqual([expect.objectContaining({kind: 'idle', willRetry: true})]);
    });

    it('CON-006 預設不檢查靜默', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        await advance(60 * 60 * 1000);

        expect(errors).toEqual([]);
        expect(connection.status).toBe('open');
    });

    it('CON-007 連上之後串流結束視為斷線，會重連', async () => {
        const {server, connection, errors, statuses} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        await settle();
        server.last.end();
        await settle();

        expect(errors).toEqual([expect.objectContaining({kind: 'ended', willRetry: true, delayMs: 1000})]);
        await advance(1000);
        expect(server.calls.length).toBe(2);
        expect(statuses).toEqual(['connecting', 'open', 'waiting', 'connecting']);
    });

    it('CON-007 讀取串流時出錯是 network，會重連', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        await settle();
        server.last.breakStream();
        await advance(1000);

        expect(errors).toEqual([expect.objectContaining({kind: 'network', willRetry: true})]);
        expect(server.calls.length).toBe(2);
    });

    it('CON-008 失敗後狀態 waiting，delayMs 之後開始下一次嘗試，延遲逐次加長', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.respond(500);
        await advance(999);
        expect(server.calls.length).toBe(1);
        expect(connection.status).toBe('waiting');

        await advance(1);
        expect(server.calls.length).toBe(2);
        server.last.respond(500);
        await advance(1999);
        expect(server.calls.length).toBe(2);
        await advance(1);
        expect(server.calls.length).toBe(3);

        expect(errors.map((error) => [error.attempt, error.delayMs])).toEqual([[1, 1000], [2, 2000]]);
    });

    it('CON-008 重試次數用完：狀態 failed，不再嘗試', async () => {
        const {server, connection, errors} = setup({backoff: {jitter: 0, maxRetries: 2}});

        connection.start();
        await settle();
        server.last.respond(500);
        await advance(1000);
        server.last.respond(500);
        await advance(2000);
        server.last.respond(500);
        await advance(10 * 60 * 1000);

        expect(server.calls.length).toBe(3);
        expect(connection.status).toBe('failed');
        expect(errors.map((error) => error.willRetry)).toEqual([true, true, false]);
        expect(errors[2]).toMatchObject({attempt: 3, delayMs: null});
    });

    it('CON-008 retryOn 回 false：狀態 failed，不消耗也不等待', async () => {
        const retryOn = vi.fn((error: ISseError) => error.status !== 401);
        const {server, connection, errors} = setup({retryOn});

        connection.start();
        await settle();
        server.last.respond(401);
        await advance(60000);

        expect(server.calls.length).toBe(1);
        expect(connection.status).toBe('failed');
        expect(errors).toEqual([expect.objectContaining({kind: 'http', status: 401, willRetry: false, delayMs: null})]);
        expect(retryOn).toHaveBeenCalledWith(expect.objectContaining({kind: 'http', status: 401, attempt: 1}));
    });

    it('CON-009 連上並維持 stableMs 之後重試次數才歸零', async () => {
        const contexts: ISseRequestContext[] = [];
        const {server, connection, errors} = setup({
            request: (context) => {
                contexts.push(context);
                return {url: 'https://example.test/stream'};
            },
        });

        connection.start();
        await settle();
        server.last.respond(500);
        await advance(1000);
        server.last.respond(500);
        await advance(2000);
        // 第三次嘗試連上，維持超過預設的 5 秒
        server.last.respond(200);
        await advance(5000);
        server.last.end();
        await settle();

        // 斷線是新的一輪的第一次失敗：延遲回到第一級
        expect(errors[2]).toMatchObject({kind: 'ended', attempt: 1, delayMs: 1000});
        await advance(1000);
        expect(contexts.map((context) => context.attempt)).toEqual([1, 2, 3, 2]);
    });

    it('CON-009 連上隨即又斷的不算數：延遲繼續加長', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        await advance(4999);
        server.last.end();
        await advance(1000);
        server.last.respond(200);
        await advance(100);
        server.last.end();
        await settle();

        expect(errors.map((error) => [error.attempt, error.delayMs])).toEqual([[1, 1000], [2, 2000]]);
    });

    it('CON-010 重連時帶 Last-Event-ID，也交給 request 函式', async () => {
        const contexts: ISseRequestContext[] = [];
        const {server, connection} = setup({
            request: (context) => {
                contexts.push(context);
                return {url: 'https://example.test/stream'};
            },
        });

        connection.start();
        await settle();
        expect(server.last.headers.has('Last-Event-ID')).toBe(false);
        server.last.respond(200);
        server.last.push('id: 41\ndata: a\n\nid: 42\ndata: b\n\n');
        await settle();
        expect(connection.lastEventId).toBe('42');
        server.last.end();
        await advance(1000);

        expect(server.last.headers.get('Last-Event-ID')).toBe('42');
        expect(contexts.map((context) => context.lastEventId)).toEqual(['', '42']);
    });

    it('CON-010 重連後伺服器沒給新的 id 時，事件仍帶著先前的 id', async () => {
        const {server, connection, events} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        server.last.push('id: 7\ndata: a\n\n');
        await settle();
        server.last.end();
        await advance(1000);
        server.last.respond(200);
        server.last.push('data: b\n\n');
        await settle();

        expect(events.map((event) => event.id)).toEqual(['7', '7']);
    });

    it('CON-010 lastEventId 選項是初始值；呼叫端自己給的 Last-Event-ID 不蓋', async () => {
        const initial = setup({lastEventId: 'resume-9'});
        initial.connection.start();
        await settle();
        expect(initial.server.last.headers.get('Last-Event-ID')).toBe('resume-9');

        const own = setup({lastEventId: 'resume-9', request: {url: 'https://example.test/stream', headers: {'last-event-id': 'mine'}}});
        own.connection.start();
        await settle();
        expect(own.server.last.headers.get('Last-Event-ID')).toBe('mine');
    });

    it('CON-011 伺服器送的 retry: 改寫基礎延遲', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        server.last.push('retry: 250\n\n');
        await settle();
        server.last.end();
        await settle();

        expect(errors[0].delayMs).toBe(250);
        await advance(250);
        expect(server.calls.length).toBe(2);
    });

    it('CON-012 時間到的時候離線：留在 waiting，恢復連線時立刻嘗試，離線不消耗次數', async () => {
        const network = createFakeNetwork();
        const {server, connection, errors} = setup({network});

        connection.start();
        await settle();
        server.last.respond(500);
        await settle();
        network.setOnline(false);
        await advance(10 * 60 * 1000);

        expect(server.calls.length).toBe(1);
        expect(connection.status).toBe('waiting');

        network.setOnline(true);
        await settle();

        expect(server.calls.length).toBe(2);
        server.last.respond(500);
        await settle();
        expect(errors.map((error) => error.attempt)).toEqual([1, 2]);
    });

    it('CON-012 等重試的期間恢復連線：不等剩下的時間', async () => {
        const network = createFakeNetwork();
        const {server, connection} = setup({network, backoff: {jitter: 0, baseDelayMs: 30000}});

        connection.start();
        await settle();
        server.last.respond(500);
        await advance(100);
        network.setOnline(false);
        await advance(100);
        network.setOnline(true);
        await settle();

        expect(server.calls.length).toBe(2);
        // 原本的計時已取消，不會再多一次
        await advance(30000);
        expect(server.calls.length).toBe(2);
    });

    it('CON-013 close()：中止請求、狀態 closed，之後不再發出事件與錯誤', async () => {
        const {server, connection, events, errors, statuses} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        await settle();
        connection.close();
        server.last.push('data: late\n\n');
        await advance(60000);

        expect(server.last.isAborted).toBe(true);
        expect(statuses).toEqual(['connecting', 'open', 'closed']);
        expect(events).toEqual([]);
        expect(errors).toEqual([]);

        connection.start();
        connection.reconnect();
        await advance(60000);
        expect(server.calls.length).toBe(1);
        expect(connection.status).toBe('closed');
    });

    it('CON-013 等重試的期間 close()：不再嘗試', async () => {
        const {server, connection} = setup();

        connection.start();
        await settle();
        server.last.respond(500);
        await settle();
        connection.close();
        await advance(60000);

        expect(server.calls.length).toBe(1);
    });

    it('CON-013 監聽函式裡 close()：同一段資料裡後面的事件不再交出', async () => {
        const {server, connection, events} = setup();
        connection.onEvent(() => connection.close());

        connection.start();
        await settle();
        server.last.respond(200);
        server.last.push('data: 1\n\ndata: 2\n\n');
        await settle();

        expect(events.map((event) => event.data)).toEqual(['1']);
    });

    it('CON-014 reconnect()：中止目前的請求、次數歸零、立刻開始新的嘗試', async () => {
        const {server, connection, errors} = setup();

        connection.start();
        await settle();
        server.last.respond(500);
        await advance(1000);
        server.last.respond(200);
        await settle();

        connection.reconnect();
        await settle();

        expect(server.calls[1].isAborted).toBe(true);
        expect(server.calls.length).toBe(3);
        expect(connection.status).toBe('connecting');
        server.last.respond(500);
        await settle();
        expect(errors[1]).toMatchObject({attempt: 1, delayMs: 1000});
    });

    it('CON-014 failed 時可以 reconnect()；idle 時無作用', async () => {
        const idle = setup();
        idle.connection.reconnect();
        await settle();
        expect(idle.server.calls.length).toBe(0);
        expect(idle.connection.status).toBe('idle');

        const {server, connection} = setup({backoff: {maxRetries: 0}});
        connection.start();
        await settle();
        server.last.respond(500);
        await settle();
        expect(connection.status).toBe('failed');

        connection.reconnect();
        await settle();
        server.last.respond(200);
        await settle();

        expect(connection.status).toBe('open');
    });

    it('CON-014 等重試的期間 reconnect()：原本排定的那一次取消', async () => {
        const {server, connection} = setup();

        connection.start();
        await settle();
        server.last.respond(500);
        await settle();
        connection.reconnect();
        await advance(1000);

        expect(server.calls.length).toBe(2);
    });

    it('CON-015 被中止的請求之後才到的資料不派發', async () => {
        const {server, connection, events} = setup();

        connection.start();
        await settle();
        server.last.respond(200);
        await settle();
        const first = server.calls[0];
        connection.reconnect();
        await settle();
        first.push('data: from-old\n\n');
        server.last.respond(200);
        server.last.push('data: from-new\n\n');
        await settle();

        expect(first.isAborted).toBe(true);
        expect(events.map((event) => event.data)).toEqual(['from-new']);
    });

    it('CON-015 逾時後才回應的舊請求不會變成第二條連線', async () => {
        const {server, connection, events} = setup({openTimeoutMs: 1000});

        connection.start();
        await advance(1000);
        const first = server.calls[0];
        await advance(1000);
        first.respond(200);
        first.push('data: stale\n\n');
        server.last.respond(200);
        server.last.push('data: fresh\n\n');
        await settle();

        expect(server.calls.length).toBe(2);
        expect(events.map((event) => event.data)).toEqual(['fresh']);
    });

    it('CON-016 事件依到達的順序交出；多位元組的字被切開也不會壞', async () => {
        const {server, connection, events} = setup();
        const bytes = new TextEncoder().encode('data: 餘額\n\ndata: 2\n\n');

        connection.start();
        await settle();
        server.last.respond(200);
        // 切在「餘」的三個位元組中間
        server.last.pushBytes(bytes.slice(0, 7));
        server.last.pushBytes(bytes.slice(7));
        server.last.push('data: 3\n\n');
        await settle();

        expect(events.map((event) => event.data)).toEqual(['餘額', '2', '3']);
    });

    it('CON-016 狀態只在改變時通知；監聽函式丟出例外不影響連線與其他監聽函式', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const server = createFakeServer();
        const connection = createSseConnection({request: {url: 'https://example.test/stream'}, fetch: server.fetch});
        const received: string[] = [];
        const statuses: TSseStatus[] = [];
        connection.onEvent(() => {
            throw new Error('listener bug');
        });
        connection.onEvent((event) => received.push(event.data));
        const off = connection.onStatus((status) => statuses.push(status));

        connection.start();
        connection.reconnect();
        await settle();
        server.last.respond(200);
        server.last.push('data: 1\n\ndata: 2\n\n');
        await settle();
        off();
        off();
        connection.close();

        expect(received).toEqual(['1', '2']);
        expect(statuses).toEqual(['connecting', 'open']);
    });
});
