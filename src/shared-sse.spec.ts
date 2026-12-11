import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {createSharedSse, type ISharedSse, type ISharedSseEvent, type ISharedSseOptions} from './shared-sse';
import type {ITabChannel} from './tab-channel';
import {createFakeHub, createFakeServer, type IFakeHub, type IFakeServer, settle} from './testing';
import type {ISseError, TSseStatus} from './types';

interface ITab {
    sse: ISharedSse;
    /** 這個分頁自己發出的請求（只有領導者會有） */
    server: IFakeServer;
    channel: ITabChannel;
    events: ISharedSseEvent[];
    statuses: TSseStatus[];
    errors: ISseError[];
}

/**
 * 開一個分頁：接在同一個 hub 上，各自有一個假伺服器（看得出請求是誰發的）
 * @param hub 分頁共用的頻道群組
 * @param tabId 分頁編號
 * @param options 蓋掉預設的選項
 */
const openTab = (hub: IFakeHub, tabId: string, options: Partial<ISharedSseOptions> = {}): ITab => {
    const server = createFakeServer();
    const channel = hub.join();
    const sse = createSharedSse({
        channelName: 'test',
        channel,
        tabId,
        request: {url: 'https://example.test/stream'},
        fetch: server.fetch,
        backoff: {jitter: 0},
        ...options,
    });
    const events: ISharedSseEvent[] = [];
    const statuses: TSseStatus[] = [];
    const errors: ISseError[] = [];
    sse.onEvent((event) => events.push(event));
    sse.onStatus((status) => statuses.push(status));
    sse.onError((error) => errors.push(error));
    return {sse, server, channel, events, statuses, errors};
};

/**
 * 開一個分頁並啟動，等它與其他分頁互通完
 * @param hub 分頁共用的頻道群組
 * @param tabId 分頁編號
 * @param options 蓋掉預設的選項
 */
const startTab = async (hub: IFakeHub, tabId: string, options: Partial<ISharedSseOptions> = {}): Promise<ITab> => {
    const tab = openTab(hub, tabId, options);
    tab.sse.start();
    await settle();
    return tab;
};

/**
 * 讓領導者的連線連上
 * @param leader 領導者
 */
const connect = async (leader: ITab): Promise<void> => {
    leader.server.last.respond(200);
    await settle();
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

describe('共用連線（SHR）', () => {
    it('SHR-001 start() 之前不參選、不連線', async () => {
        const hub = createFakeHub();
        const tab = openTab(hub, 'a');

        await settle();

        expect(tab.sse.status).toBe('idle');
        expect(hub.leader).toBeNull();
        expect(tab.server.calls.length).toBe(0);
    });

    it('SHR-001 只有領導者建立連線，跟隨者不發請求、不呼叫 request', async () => {
        const hub = createFakeHub();
        const followerRequest = vi.fn(() => ({url: 'https://example.test/stream'}));
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b', {request: followerRequest});

        await advance(1000);

        expect(a.sse.isLeader).toBe(true);
        expect(b.sse.isLeader).toBe(false);
        expect(a.server.calls.length).toBe(1);
        expect(b.server.calls.length).toBe(0);
        expect(followerRequest).not.toHaveBeenCalled();
        expect(b.statuses[0]).toBe('connecting');
    });

    it('SHR-002 每個分頁都收到同一個事件，origin 分得出是不是自己連線收到的', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        const c = await startTab(hub, 'c');
        await connect(a);

        a.server.last.push('id: 1\nevent: price\ndata: {"v":10}\n\n');
        await settle();

        expect(a.events).toEqual([{type: 'price', data: '{"v":10}', id: '1', origin: 'server', isReplay: false}]);
        expect(b.events).toEqual([{type: 'price', data: '{"v":10}', id: '1', origin: 'tab', isReplay: false}]);
        expect(c.events).toEqual(b.events);
    });

    it('SHR-002 on(type) 只收到那個類型', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        const onLeader: string[] = [];
        const onFollower: string[] = [];
        a.sse.on('price', (event) => onLeader.push(event.data));
        const off = b.sse.on('price', (event) => onFollower.push(event.data));
        await connect(a);

        a.server.last.push('event: price\ndata: 1\n\nevent: other\ndata: x\n\nevent: price\ndata: 2\n\n');
        await settle();
        off();
        a.server.last.push('event: price\ndata: 3\n\n');
        await settle();

        expect(onLeader).toEqual(['1', '2', '3']);
        expect(onFollower).toEqual(['1', '2']);
    });

    it('SHR-003 領導者的狀態改變時，跟隨者的狀態跟著變', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');

        await connect(a);
        expect(b.sse.status).toBe('open');

        a.server.last.end();
        await settle();
        expect(b.sse.status).toBe('waiting');

        await advance(1000);
        expect(b.sse.status).toBe('connecting');
        expect(b.statuses).toEqual(['connecting', 'open', 'waiting', 'connecting']);
        expect(a.statuses).toEqual(b.statuses);
    });

    it('SHR-004 晚加入的分頁拿到目前的狀態，以及 replayTypes 各類型的最後一個事件', async () => {
        const hub = createFakeHub();
        const options = {replayTypes: ['balance']};
        const a = await startTab(hub, 'a', options);
        await connect(a);
        a.server.last.push('event: balance\ndata: 100\n\nevent: notice\ndata: hello\n\nevent: balance\ndata: 250\n\n');
        await settle();

        const b = await startTab(hub, 'b', options);

        expect(b.sse.status).toBe('open');
        expect(b.events).toEqual([{type: 'balance', data: '250', id: '', origin: 'tab', isReplay: true}]);
    });

    it('SHR-004 已經收過那個類型的分頁不會再補發一次', async () => {
        const hub = createFakeHub();
        const options = {replayTypes: ['balance']};
        const a = await startTab(hub, 'a', options);
        const b = await startTab(hub, 'b', options);
        await connect(a);
        a.server.last.push('event: balance\ndata: 100\n\n');
        await settle();

        await startTab(hub, 'c', options);

        expect(b.events.map((event) => [event.data, event.isReplay])).toEqual([['100', false]]);
        expect(a.events.length).toBe(1);
    });

    it('SHR-004 replayTypes 預設是空的：不補發', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        await connect(a);
        a.server.last.push('event: balance\ndata: 100\n\n');
        await settle();

        const b = await startTab(hub, 'b');

        expect(b.sse.status).toBe('open');
        expect(b.events).toEqual([]);
    });

    it('SHR-005 領導者離開後由其餘分頁之一接手，並以最後一個事件的 id 接續', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        const c = await startTab(hub, 'c');
        await connect(a);
        a.server.last.push('id: 41\ndata: x\n\n');
        await settle();

        a.sse.close();
        await settle();

        expect(a.server.last.isAborted).toBe(true);
        expect(b.sse.isLeader).toBe(true);
        expect(b.server.calls.length).toBe(1);
        expect(b.server.last.headers.get('Last-Event-ID')).toBe('41');
        expect(c.sse.isLeader).toBe(false);
        expect(c.sse.status).toBe('connecting');

        await connect(b);
        b.server.last.push('id: 42\ndata: y\n\n');
        await settle();

        expect(c.sse.status).toBe('open');
        expect(c.events.map((event) => [event.data, event.origin])).toEqual([['x', 'tab'], ['y', 'tab']]);
        expect(b.events.map((event) => [event.data, event.origin])).toEqual([['x', 'tab'], ['y', 'server']]);
    });

    it('SHR-005 接手的分頁保有補發用的事件，之後加入的分頁拿得到', async () => {
        const hub = createFakeHub();
        const options = {replayTypes: ['balance']};
        const a = await startTab(hub, 'a', options);
        const b = await startTab(hub, 'b', options);
        await connect(a);
        a.server.last.push('event: balance\ndata: 100\n\n');
        await settle();
        a.sse.close();
        await settle();

        const c = await startTab(hub, 'c', options);

        expect(b.sse.isLeader).toBe(true);
        expect(c.events).toEqual([{type: 'balance', data: '100', id: '', origin: 'tab', isReplay: true}]);
    });

    it('SHR-006 兩個領導者時，分頁編號比較大的讓出、比較小的維持', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        const c = await startTab(hub, 'c');
        await connect(a);

        hub.duplicate(b.channel);
        await settle();
        // b 一度當上領導者、發了請求，然後讓出
        expect(b.server.calls.length).toBe(1);
        expect(b.server.last.isAborted).toBe(true);
        expect(b.sse.isLeader).toBe(false);
        expect(a.sse.isLeader).toBe(true);
        expect(a.server.last.isAborted).toBe(false);
        expect(b.sse.status).toBe('open');
        expect(c.sse.status).toBe('open');

        a.server.last.push('data: 1\n\n');
        await settle();
        expect(b.events.map((event) => event.origin)).toEqual(['tab']);
        expect(c.events.length).toBe(1);
    });

    it('SHR-006 原本的領導者編號比較大時，由它讓出；讓出後重新參選', async () => {
        const hub = createFakeHub();
        const z = await startTab(hub, 'z');
        const a = await startTab(hub, 'a');
        await connect(z);

        hub.duplicate(a.channel);
        await settle();

        expect(z.server.last.isAborted).toBe(true);
        expect(z.sse.isLeader).toBe(false);
        expect(a.sse.isLeader).toBe(true);

        await connect(a);
        expect(z.sse.status).toBe('open');

        // z 讓出後仍在參選：a 離開時接手
        a.sse.close();
        await settle();
        expect(z.sse.isLeader).toBe(true);
        expect(z.server.calls.length).toBe(2);
    });

    it('SHR-007 領導者 reconnect() 直接重連；跟隨者轉請領導者重連', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        await connect(a);

        a.sse.reconnect();
        await settle();
        expect(a.server.calls.length).toBe(2);
        expect(a.server.calls[0].isAborted).toBe(true);

        await connect(a);
        b.sse.reconnect();
        await settle();

        expect(a.server.calls.length).toBe(3);
        expect(a.server.calls[1].isAborted).toBe(true);
        expect(b.server.calls.length).toBe(0);
        expect(b.sse.status).toBe('connecting');
    });

    it('SHR-008 跟隨者 close()：狀態 closed，之後不再收到事件，其他分頁不受影響', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        await connect(a);

        b.sse.close();
        b.sse.start();
        a.server.last.push('data: 1\n\n');
        await settle();

        expect(b.sse.status).toBe('closed');
        expect(b.statuses).toEqual(['connecting', 'open', 'closed']);
        expect(b.events).toEqual([]);
        expect(a.sse.status).toBe('open');
        expect(a.events.length).toBe(1);
    });

    it('SHR-008 領導者 close()：其他分頁不會跟著變成 closed', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        const c = await startTab(hub, 'c');
        await connect(a);

        a.sse.close();
        await settle();

        expect(a.sse.status).toBe('closed');
        expect(a.sse.isLeader).toBe(false);
        expect(b.statuses.indexOf('closed')).toBe(-1);
        expect(c.statuses.indexOf('closed')).toBe(-1);
        expect(hub.leader).toBe(b.channel);
    });

    it('SHR-009 連線的錯誤只在領導者發出，跟隨者只看得到狀態', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');

        a.server.last.respond(503);
        await settle();

        expect(a.errors).toEqual([expect.objectContaining({kind: 'http', status: 503, willRetry: true})]);
        expect(b.errors).toEqual([]);
        expect(b.sse.status).toBe('waiting');
    });

    it('SHR-010 頻道上不是這個套件格式的訊息忽略', async () => {
        const hub = createFakeHub();
        const a = await startTab(hub, 'a');
        const b = await startTab(hub, 'b');
        const stranger = hub.join();
        await connect(a);

        [
            null,
            'text',
            42,
            {kind: 'event'},
            {kind: 'event', from: 'x', event: {type: 1}},
            {kind: 'state', from: 'x', status: 'closed', events: []},
            {kind: 'state', from: 'x', status: 'open'},
            {kind: 'unknown', from: 'x'},
        ].forEach((message) => stranger.post(message));
        await settle();

        expect(b.events).toEqual([]);
        expect(b.sse.status).toBe('open');
        expect(a.sse.isLeader).toBe(true);
        expect(a.server.calls.length).toBe(1);
    });

    it('SHR-010 監聽函式丟出例外不影響轉播與其他監聽函式', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const hub = createFakeHub();
        const a = openTab(hub, 'a');
        a.sse.on('message', () => {
            throw new Error('listener bug');
        });
        const received: string[] = [];
        a.sse.on('message', (event) => received.push(event.data));
        a.sse.start();
        await settle();
        const b = await startTab(hub, 'b');
        await connect(a);

        a.server.last.push('data: 1\n\ndata: 2\n\n');
        await settle();

        expect(received).toEqual(['1', '2']);
        expect(b.events.map((event) => event.data)).toEqual(['1', '2']);
    });
});
