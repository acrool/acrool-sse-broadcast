/*
 * 事件的輔助（規格：SPEC.md 的 EVT）。套件本身不解析 data；要不要當成 JSON 由呼叫端決定。
 */
import type {ISseEvent} from './types';

/**
 * 把事件的 data 當 JSON 解析（EVT-001）
 * @param event 事件
 * @returns 解析的結果；不是合法的 JSON 時回 null。型別由呼叫端指定，這裡不驗證內容
 */
export const readJson = <T = unknown>(event: Pick<ISseEvent, 'data'>): T | null => {
    try {
        return JSON.parse(event.data) as T;
    } catch {
        return null;
    }
};
