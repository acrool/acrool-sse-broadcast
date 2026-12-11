/*
 * 最小的事件發送器（套件內部用，不對外）。
 * 一個監聽函式丟出例外不影響其他監聽函式，也不影響發出事件的流程（CON-016、SHR-010）。
 */
import type {TOff} from './types';

export interface IEmitter<T> {
    /**
     * 訂閱
     * @param listener 監聽函式
     */
    on: (listener: (value: T) => void) => TOff;
    /**
     * 通知所有監聽函式
     * @param value 要交出去的值
     */
    emit: (value: T) => void;
    /** 移除所有監聽函式 */
    clear: () => void;
}

/** 建立發送器 */
export const createEmitter = <T>(): IEmitter<T> => {
    let listeners: Array<(value: T) => void> = [];

    return {
        on(listener: (value: T) => void): TOff {
            listeners = listeners.concat(listener);
            return () => {
                const index = listeners.indexOf(listener);
                if (index >= 0) listeners = listeners.slice(0, index).concat(listeners.slice(index + 1));
            };
        },
        emit(value: T): void {
            // 通知途中訂閱或退訂，不影響這一輪
            const current = listeners;
            for (const listener of current) {
                try {
                    listener(value);
                } catch (error) {
                    console.error('[@acrool/sse-broadcast] listener threw', error);
                }
            }
        },
        clear(): void {
            listeners = [];
        },
    };
};
