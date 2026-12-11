/*
 * event stream 的解析（規格：SPEC.md 的 PAR）。
 * 只管「文字 → 事件」：不知道連線，也不解析 data 的內容。每一條連線用一個新的解析器。
 */
import type {ISseEvent} from './types';

export interface ISseParserHandlers {
    /** 一個事件完成（遇到空白行）時呼叫 */
    onEvent: (event: ISseEvent) => void;
    /** 伺服器以 `retry:` 指定重連的間隔（毫秒）時呼叫 */
    onRetry?: (ms: number) => void;
}

export interface ISseParserOptions {
    /** 上一條連線留下的最後一個事件 id：在伺服器送出新的 id 之前，事件都帶著它 */
    lastEventId?: string;
    /** 有 `event` 欄位但沒有 `data` 的區塊也派發（PAR-005）；預設不派發 */
    emitEmptyEvents?: boolean;
}

export interface ISseParser {
    /**
     * 餵入下一段文字；可以切在任何位置（PAR-002）
     * @param text 已經解碼的文字
     */
    feed: (text: string) => void;
}

const LF = 10;
const CR = 13;
const BOM = 0xFEFF;

/**
 * 建立解析器
 * @param handlers 事件與 retry 的去處
 * @param options 選項
 */
export const createSseParser = (handlers: ISseParserHandlers, options: ISseParserOptions = {}): ISseParser => {
    const emitEmptyEvents = options.emitEmptyEvents === true;

    /** 還沒遇到行結尾的殘段 */
    let buffer = '';
    let isAtStart = true;
    /** 上一段以 \r 結尾：下一段開頭的 \n 屬於同一個行結尾 */
    let shouldSkipLf = false;

    let lastEventId = options.lastEventId || '';
    let type = '';
    let dataLines: string[] = [];

    /** 空白行：把目前的區塊派發出去，然後清空 */
    const dispatch = (): void => {
        const hasData = dataLines.length > 0;
        if (hasData || (emitEmptyEvents && type !== '')) {
            handlers.onEvent({type: type || 'message', data: dataLines.join('\n'), id: lastEventId});
        }
        type = '';
        dataLines = [];
    };

    /**
     * 處理一行（不含行結尾）
     * @param line 一行的內容
     */
    const processLine = (line: string): void => {
        if (line === '') {
            dispatch();
            return;
        }
        // 註解（PAR-004）
        if (line.charAt(0) === ':') return;

        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.charAt(0) === ' ') value = value.slice(1);

        switch (field) {
            case 'event':
                type = value;
                break;
            case 'data':
                dataLines.push(value);
                break;
            case 'id':
                if (value.indexOf('\0') < 0) lastEventId = value;
                break;
            case 'retry':
                if (/^\d+$/.test(value) && handlers.onRetry) handlers.onRetry(parseInt(value, 10));
                break;
            default:
                break;
        }
    };

    /**
     * 從 `from` 起找下一個行結尾字元的位置；沒有則 -1
     * @param from 起點
     */
    const findLineEnd = (from: number): number => {
        for (let index = from; index < buffer.length; index++) {
            const code = buffer.charCodeAt(index);
            if (code === LF || code === CR) return index;
        }
        return -1;
    };

    return {
        feed(text: string): void {
            let input = text;
            if (input === '') return;

            if (isAtStart) {
                isAtStart = false;
                if (input.charCodeAt(0) === BOM) input = input.slice(1);
            }
            if (shouldSkipLf) {
                shouldSkipLf = false;
                if (input.charCodeAt(0) === LF) input = input.slice(1);
            }
            buffer += input;

            let start = 0;
            for (;;) {
                const end = findLineEnd(start);
                if (end < 0) break;

                const line = buffer.slice(start, end);
                start = end + 1;
                if (buffer.charCodeAt(end) === CR) {
                    if (start < buffer.length) {
                        if (buffer.charCodeAt(start) === LF) start += 1;
                    } else {
                        // \r 是這一段的最後一個字元：\n 可能在下一段
                        shouldSkipLf = true;
                    }
                }
                processLine(line);
            }
            buffer = buffer.slice(start);
        },
    };
};
