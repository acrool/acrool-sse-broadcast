/*
 * 測試用的假連線狀態（規格：SPEC.md 的 TST-006）：交給 `network` 選項，由測試切換裝置是不是連線中。
 */
import type {INetwork} from '../types';

export interface IFakeNetwork extends INetwork {
    /**
     * 切換連線狀態；從離線變回連線時通知訂閱者
     * @param isOnline 是不是連線中
     */
    setOnline: (isOnline: boolean) => void;
}

/** 建立假的連線狀態；一開始是連線中 */
export const createFakeNetwork = (): IFakeNetwork => {
    let isOnline = true;
    let listeners: Array<() => void> = [];

    return {
        isOnline: () => isOnline,
        onOnline: (listener) => {
            listeners = listeners.concat(listener);
            return () => {
                listeners = listeners.filter((item) => item !== listener);
            };
        },
        setOnline: (next) => {
            const wasOnline = isOnline;
            isOnline = next;
            if (next && !wasOnline) listeners.forEach((listener) => listener());
        },
    };
};
