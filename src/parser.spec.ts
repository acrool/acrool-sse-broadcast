import {describe, expect, it} from 'vitest';

import {createSseParser, type ISseParserOptions} from './parser';
import type {ISseEvent} from './types';

/**
 * 把幾段文字依序餵給解析器，收集結果
 * @param chunks 依序餵入的文字
 * @param options 解析器的選項
 */
const parse = (chunks: string[], options: ISseParserOptions = {}): {events: ISseEvent[]; retries: number[]} => {
    const events: ISseEvent[] = [];
    const retries: number[] = [];
    const parser = createSseParser({onEvent: (event) => events.push(event), onRetry: (ms) => retries.push(ms)}, options);
    chunks.forEach((chunk) => parser.feed(chunk));
    return {events, retries};
};

describe('解析（PAR）', () => {
    it('PAR-001 以空白行結束一個事件', () => {
        const {events} = parse(['data: a\n\ndata: b\n\n']);

        expect(events).toEqual([
            {type: 'message', data: 'a', id: ''},
            {type: 'message', data: 'b', id: ''},
        ]);
    });

    it('PAR-001 行結尾接受 \\n、\\r\\n、\\r，可以混用', () => {
        const {events} = parse(['event: x\r\ndata: 1\r\n\r\nevent: y\rdata: 2\r\revent: z\ndata: 3\r\n\n']);

        expect(events.map((event) => [event.type, event.data])).toEqual([['x', '1'], ['y', '2'], ['z', '3']]);
    });

    it('PAR-002 一個事件分成好幾段、一段裡有好幾個事件，結果與一次餵完相同', () => {
        const text = 'id: 7\nevent: tick\ndata: {"n":1}\n\nevent: tock\ndata: {"n":2}\n\n';
        const whole = parse([text]).events;

        // 每一個可能的切點都切一次
        for (let index = 1; index < text.length; index++) {
            expect(parse([text.slice(0, index), text.slice(index)]).events).toEqual(whole);
        }
        // 一次一個字元
        expect(parse(text.split('')).events).toEqual(whole);
        expect(whole).toEqual([
            {type: 'tick', data: '{"n":1}', id: '7'},
            {type: 'tock', data: '{"n":2}', id: '7'},
        ]);
    });

    it('PAR-002 \\r\\n 剛好被切開時不會多出一個空白行', () => {
        const {events} = parse(['data: a\r', '\ndata: b\r', '\n\r', '\n']);

        expect(events).toEqual([{type: 'message', data: 'a\nb', id: ''}]);
    });

    it('PAR-003 event 是類型，沒有或是空的就是 message', () => {
        const {events} = parse(['event: named\ndata: 1\n\ndata: 2\n\nevent:\ndata: 3\n\n']);

        expect(events.map((event) => event.type)).toEqual(['named', 'message', 'message']);
    });

    it('PAR-003 多行 data 以 \\n 相接；冒號後只去掉第一個空白', () => {
        const {events} = parse(['data: line 1\ndata:line 2\ndata:  indented\ndata\n\n']);

        expect(events[0].data).toBe('line 1\nline 2\n indented\n');
    });

    it('PAR-003 id 記到下一次被改寫為止；含 NUL 的 id 忽略', () => {
        const {events} = parse(['id: a\ndata: 1\n\ndata: 2\n\nid: b\0c\ndata: 3\n\nid\ndata: 4\n\n']);

        expect(events.map((event) => event.id)).toEqual(['a', 'a', 'a', '']);
    });

    it('PAR-003 retry 只收純數字，回報給 onRetry、不產生事件', () => {
        const {events, retries} = parse(['retry: 3000\n\nretry: 1.5\nretry: abc\nretry:\n\n']);

        expect(retries).toEqual([3000]);
        expect(events).toEqual([]);
    });

    it('PAR-003 不認得的欄位忽略', () => {
        const {events} = parse(['foo: bar\ndata: 1\nEvent: upper\n\n']);

        expect(events).toEqual([{type: 'message', data: '1', id: ''}]);
    });

    it('PAR-004 以 : 開頭的行是註解，不產生事件', () => {
        const {events} = parse([': ping\n\n:\n\n: keep-alive\ndata: 1\n\n']);

        expect(events).toEqual([{type: 'message', data: '1', id: ''}]);
    });

    it('PAR-004 串流開頭的 BOM 去掉', () => {
        const {events} = parse(['\uFEFFdata: 1\n\n']);

        expect(events).toEqual([{type: 'message', data: '1', id: ''}]);
    });

    it('PAR-005 沒有 data 欄位的區塊不派發', () => {
        const {events} = parse(['event: connected\n\nid: 9\n\ndata: 1\n\n']);

        expect(events).toEqual([{type: 'message', data: '1', id: '9'}]);
    });

    it('PAR-005 emitEmptyEvents 為真時，有 event 欄位的區塊沒有 data 也派發', () => {
        const {events} = parse(['event: connected\n\nid: 9\n\n: comment\n\n'], {emitEmptyEvents: true});

        expect(events).toEqual([{type: 'connected', data: '', id: ''}]);
    });

    it('PAR-006 還沒遇到空白行的區塊不派發', () => {
        const {events} = parse(['data: 1\n\ndata: unfinished\n']);

        expect(events).toEqual([{type: 'message', data: '1', id: ''}]);
    });

    it('PAR-006 新的解析器不會接到上一個解析器沒完成的那一段', () => {
        parse(['event: stale\ndata: left']);
        const {events} = parse(['data: fresh\n\n']);

        expect(events).toEqual([{type: 'message', data: 'fresh', id: ''}]);
    });
});
