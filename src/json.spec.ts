import {describe, expect, it} from 'vitest';

import {readJson} from './json';

describe('事件的輔助（EVT）', () => {
    it('EVT-001 readJson 把 data 當 JSON 解析', () => {
        expect(readJson<{balance: string}>({data: '{"balance":"12.50"}'})).toEqual({balance: '12.50'});
        expect(readJson({data: '[1,2]'})).toEqual([1, 2]);
        expect(readJson({data: '0'})).toBe(0);
    });

    it('EVT-001 不是合法的 JSON 時回 null，不丟例外', () => {
        expect(readJson({data: ''})).toBeNull();
        expect(readJson({data: 'plain text'})).toBeNull();
        expect(readJson({data: '{"broken":'})).toBeNull();
    });
});
