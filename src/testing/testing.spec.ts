import {describe, expect, it} from 'vitest';

import type {ITabChannel} from '../tab-channel';
import {createFakeHub, createFakeNetwork, createFakeServer, settle} from './index';

/**
 * 發一個請求給假伺服器，並記下它的結果（不等它）
 * @param fetchImpl 假伺服器的 fetch
 * @param init 請求的選項
 */
const request = (fetchImpl: typeof fetch, init: RequestInit = {}): {response: Response | null; error: Error | null} => {
    const result: {response: Response | null; error: Error | null} = {response: null, error: null};
    fetchImpl('https://example.test/stream', init).then(
        (response) => {
            result.response = response;
        },
        (error: Error) => {
            result.error = error;
        },
    );
    return result;
};

/**
 * 讀取一次，並記下結果（不等它）
 * @param response 假伺服器的回應
 */
const read = (response: Response): {text: string | null; isDone: boolean; error: Error | null} => {
    const result: {text: string | null; isDone: boolean; error: Error | null} = {text: null, isDone: false, error: null};
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    reader.read().then(
        ({done, value}) => {
            result.isDone = done;
            result.text = value ? new TextDecoder().decode(value) : null;
        },
        (error: Error) => {
            result.error = error;
        },
    );
    return result;
};

/**
 * 參選並記下有沒有選上
 * @param channel 頻道
 */
const campaign = (channel: ITabChannel): {isLeader: boolean} => {
    const result = {isLeader: false};
    void channel.awaitLeadership().then(() => {
        result.isLeader = true;
    });
    return result;
};

describe('測試替身（TST）', () => {
    it('TST-001 每次 fetch 留下一筆請求，respond() 之前不會有回應', async () => {
        const server = createFakeServer();

        const first = request(server.fetch, {method: 'POST', headers: {Authorization: 'Bearer t'}, body: '{}'});
        await settle();

        expect(server.calls.length).toBe(1);
        expect(server.last.url).toBe('https://example.test/stream');
        expect(server.last.init.method).toBe('POST');
        expect(server.last.init.body).toBe('{}');
        expect(server.last.headers.get('authorization')).toBe('Bearer t');
        expect(first.response).toBeNull();

        server.last.respond();
        await settle();
        expect(first.response).toMatchObject({ok: true, status: 200});

        request(server.fetch);
        expect(server.calls.length).toBe(2);
        expect(server.last).toBe(server.calls[1]);
    });

    it('TST-001 respond(status) 決定狀態碼；respond(status, false) 是沒有 body 的回應', async () => {
        const server = createFakeServer();

        const refused = request(server.fetch);
        server.last.respond(503);
        const empty = request(server.fetch);
        server.last.respond(204, false);
        await settle();

        expect(refused.response).toMatchObject({ok: false, status: 503});
        expect(empty.response).toMatchObject({ok: true, status: 204, body: null});
    });

    it('TST-001 push()、pushBytes() 依序送資料（先送後讀也可以），end() 正常結束串流', async () => {
        const server = createFakeServer();
        const pending = request(server.fetch);
        server.last.respond();
        await settle();
        const response = pending.response as Response;

        // 還沒有資料：讀取等著
        const first = read(response);
        await settle();
        expect(first.text).toBeNull();

        server.last.push('data: 1\n\n');
        await settle();
        expect(first.text).toBe('data: 1\n\n');

        // 先送後讀
        server.last.pushBytes(new TextEncoder().encode('data: 2\n\n'));
        server.last.end();
        const second = read(response);
        const third = read(response);
        await settle();

        expect(second.text).toBe('data: 2\n\n');
        expect(third.isDone).toBe(true);
    });

    it('TST-001 breakStream() 讓讀取失敗，failFetch() 讓還沒回應的請求失敗', async () => {
        const server = createFakeServer();
        const opened = request(server.fetch);
        server.last.respond();
        await settle();
        const reading = read(opened.response as Response);
        server.last.breakStream();

        const unreachable = request(server.fetch);
        server.last.failFetch();
        await settle();

        expect(reading.error).toBeInstanceOf(TypeError);
        expect(unreachable.error).toBeInstanceOf(TypeError);
        expect(unreachable.response).toBeNull();
    });

    it('TST-002 用戶端中止請求：isAborted 為真，還沒回應的請求以 AbortError 結束', async () => {
        const server = createFakeServer();
        const controller = new AbortController();
        const pending = request(server.fetch, {signal: controller.signal});
        expect(server.last.isAborted).toBe(false);

        controller.abort();
        await settle();

        expect(server.last.isAborted).toBe(true);
        expect(pending.error).toMatchObject({name: 'AbortError'});
    });

    it('TST-002 連上之後中止：等待中與之後的讀取都以 AbortError 結束', async () => {
        const server = createFakeServer();
        const controller = new AbortController();
        const pending = request(server.fetch, {signal: controller.signal});
        server.last.respond();
        await settle();
        const waiting = read(pending.response as Response);

        controller.abort();
        server.last.push('data: late\n\n');
        const after = read(pending.response as Response);
        await settle();

        expect(waiting.error).toMatchObject({name: 'AbortError'});
        expect(after.error).toMatchObject({name: 'AbortError'});
        expect(after.text).toBeNull();
    });

    it('TST-003 同一個 hub 的頻道互通、自己收不到；不同的 hub 不互通', async () => {
        const hub = createFakeHub();
        const a = hub.join();
        const b = hub.join();
        const c = hub.join();
        const outsider = createFakeHub().join();
        const received: Record<string, unknown[]> = {a: [], b: [], c: [], outsider: []};
        a.onMessage((message) => received.a.push(message));
        b.onMessage((message) => received.b.push(message));
        const off = c.onMessage((message) => received.c.push(message));
        outsider.onMessage((message) => received.outsider.push(message));

        a.post({n: 1});
        await settle();
        off();
        a.post({n: 2});
        await settle();

        expect(received).toEqual({a: [], b: [{n: 1}, {n: 2}], c: [{n: 1}], outsider: []});
        expect(hub.messages).toEqual([{n: 1}, {n: 2}]);
    });

    it('TST-003 訊息不是同步送達，對方拿到的是複本；關閉的頻道不收也不送', async () => {
        const hub = createFakeHub();
        const a = hub.join();
        const b = hub.join();
        const closed = hub.join();
        const received: unknown[] = [];
        const receivedByClosed: unknown[] = [];
        b.onMessage((message) => received.push(message));
        closed.onMessage((message) => receivedByClosed.push(message));
        const original = {nested: {n: 1}};

        closed.close();
        closed.post('from closed');
        a.post(original);
        expect(received).toEqual([]);
        await settle();

        expect(received).toEqual([{nested: {n: 1}}]);
        expect(received[0]).not.toBe(original);
        expect(receivedByClosed).toEqual([]);
    });

    it('TST-004 領導者依參選的先後決定，同時只有一個', async () => {
        const hub = createFakeHub();
        const a = hub.join();
        const b = hub.join();
        const bystander = hub.join();
        expect(hub.leader).toBeNull();

        const second = campaign(b);
        const first = campaign(a);
        await settle();

        // b 先參選
        expect([first.isLeader, second.isLeader]).toEqual([false, true]);
        expect(hub.leader).toBe(b);
        expect(hub.leader).not.toBe(bystander);
    });

    it('TST-004 領導者 close() 或 resign() 之後由下一個參選的接手', async () => {
        const hub = createFakeHub();
        const a = hub.join();
        const b = hub.join();
        const c = hub.join();
        campaign(a);
        const second = campaign(b);
        const third = campaign(c);
        await settle();

        a.resign();
        await settle();
        expect(hub.leader).toBe(b);
        expect([second.isLeader, third.isLeader]).toEqual([true, false]);

        // 放棄之後再參選：排到最後
        const again = campaign(a);
        b.close();
        await settle();
        expect(hub.leader).toBe(c);
        expect([third.isLeader, again.isLeader]).toEqual([true, false]);

        c.close();
        await settle();
        expect(hub.leader).toBe(a);
        expect(again.isLeader).toBe(true);
    });

    it('TST-005 duplicate()：讓參選中的頻道也當上領導者，並通知所有領導者', async () => {
        const hub = createFakeHub();
        const a = hub.join();
        const b = hub.join();
        const c = hub.join();
        const notified: string[] = [];
        a.onDuplicate(() => notified.push('a'));
        b.onDuplicate(() => notified.push('b'));
        c.onDuplicate(() => notified.push('c'));
        campaign(a);
        const second = campaign(b);
        campaign(c);
        await settle();

        hub.duplicate(b);
        await settle();

        expect(second.isLeader).toBe(true);
        expect(notified).toEqual(['a', 'b']);
    });

    it('TST-005 對沒有在參選的頻道呼叫 duplicate() 會丟例外', () => {
        const hub = createFakeHub();
        const idle = hub.join();

        expect(() => hub.duplicate(idle)).toThrow('not campaigning');
    });

    it('TST-006 假連線狀態：從離線變回連線時通知，其餘的切換不通知', () => {
        const network = createFakeNetwork();
        let notified = 0;
        const off = network.onOnline(() => {
            notified += 1;
        });
        expect(network.isOnline()).toBe(true);

        network.setOnline(true);
        network.setOnline(false);
        expect(network.isOnline()).toBe(false);
        expect(notified).toBe(0);

        network.setOnline(true);
        expect(notified).toBe(1);

        off();
        network.setOnline(false);
        network.setOnline(true);
        expect(notified).toBe(1);
    });

    it('TST-007 settle() 讓排隊中的 Promise 回呼都跑完，不推進計時器', async () => {
        const steps: string[] = [];
        const timer = setTimeout(() => steps.push('timer'), 0);
        void Promise.resolve()
            .then(() => steps.push('first'))
            .then(() => steps.push('second'))
            .then(() => Promise.resolve().then(() => steps.push('nested')));

        await settle();
        clearTimeout(timer);

        expect(steps).toEqual(['first', 'second', 'nested']);
    });
});
