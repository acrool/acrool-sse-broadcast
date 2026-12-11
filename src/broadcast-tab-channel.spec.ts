import {afterEach, describe, expect, it} from 'vitest';

import {createBroadcastTabChannel} from './broadcast-tab-channel';
import type {ITabChannel} from './tab-channel';

/*
 * 這一組用真的 broadcast-channel（simulate 傳輸：同一個行程內互通）與真的計時器，
 * 驗證的是轉接有沒有接對；選舉本身是 broadcast-channel 的事。
 */

let serial = 0;
let opened: ITabChannel[] = [];

/** 每個案例用自己的頻道名稱，互不干擾 */
const uniqueName = (): string => {
    serial += 1;
    return `sse-broadcast-spec-${serial}`;
};

/**
 * 開一個頻道（案例結束時自動關閉）
 * @param name 頻道名稱
 */
const open = (name: string): ITabChannel => {
    const channel = createBroadcastTabChannel(name, {channel: {type: 'simulate'}, responseTimeMs: 20, fallbackIntervalMs: 100});
    opened.push(channel);
    return channel;
};

/**
 * 等一段真的時間
 * @param ms 毫秒
 */
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

afterEach(() => {
    opened.forEach((channel) => channel.close());
    opened = [];
});

describe('頻道（CHN）', () => {
    it('CHN-001 post() 的訊息其他實例收得到，自己收不到', async () => {
        const name = uniqueName();
        const a = open(name);
        const b = open(name);
        const c = open(name);
        const other = open(uniqueName());
        const received: Record<string, unknown[]> = {a: [], b: [], c: [], other: []};
        a.onMessage((message) => received.a.push(message));
        b.onMessage((message) => received.b.push(message));
        c.onMessage((message) => received.c.push(message));
        other.onMessage((message) => received.other.push(message));
        await wait(20);

        a.post({kind: 'hello', n: 1});
        await wait(50);

        expect(received).toEqual({a: [], b: [{kind: 'hello', n: 1}], c: [{kind: 'hello', n: 1}], other: []});
    });

    it('CHN-002 同名頻道的實例之中同時只有一個取得領導權', async () => {
        const name = uniqueName();
        const results = [open(name), open(name), open(name)].map(campaign);

        await wait(400);

        expect(results.filter((result) => result.isLeader).length).toBe(1);
    });

    it('CHN-003 領導者 close() 之後，其餘參選的實例之一取得領導權', async () => {
        const name = uniqueName();
        const a = open(name);
        const first = campaign(a);
        await wait(150);
        const b = open(name);
        const second = campaign(b);
        await wait(150);
        expect([first.isLeader, second.isLeader]).toEqual([true, false]);

        a.close();
        await wait(400);

        expect(second.isLeader).toBe(true);
    });

    it('CHN-004 resign()：放棄領導權，其餘參選的實例之一接手；再呼叫 awaitLeadership() 是重新參選', async () => {
        const name = uniqueName();
        const a = open(name);
        const first = campaign(a);
        await wait(150);
        const b = open(name);
        const second = campaign(b);
        await wait(150);
        expect([first.isLeader, second.isLeader]).toEqual([true, false]);

        a.resign();
        await wait(400);
        expect(second.isLeader).toBe(true);

        // a 重新參選：b 還在，選不上；b 離開後才接手
        const again = campaign(a);
        await wait(300);
        expect(again.isLeader).toBe(false);
        b.close();
        await wait(400);
        expect(again.isLeader).toBe(true);

        // 放棄之後頻道照常收送訊息
        const c = open(name);
        const received: unknown[] = [];
        c.onMessage((message) => received.push(message));
        await wait(20);
        a.post('still here');
        await wait(50);
        expect(received).toEqual(['still here']);
    });

    it('CHN-005 close() 之後不再收到訊息，post()、resign() 不丟例外，等待中的參選不再有結果', async () => {
        const name = uniqueName();
        const a = open(name);
        const leader = campaign(a);
        await wait(150);
        const b = open(name);
        const received: unknown[] = [];
        b.onMessage((message) => received.push(message));
        const waiting = campaign(b);
        await wait(50);

        b.close();
        b.close();
        a.post('after close');
        expect(() => {
            b.post('ignored');
            b.resign();
        }).not.toThrow();
        a.close();
        await wait(400);

        expect(leader.isLeader).toBe(true);
        expect(received).toEqual([]);
        expect(waiting.isLeader).toBe(false);
    });
});
