/*
 * ITabChannel 的 broadcast-channel 實作（規格：SPEC.md 的 CHN）。
 * 只管「分頁之間傳訊息、選出一個領導者」：不知道 SSE。這是套件裡唯一 import broadcast-channel 的檔案。
 */
import {BroadcastChannel, type BroadcastChannelOptions, createLeaderElection, type LeaderElector} from 'broadcast-channel';

import {createEmitter} from './emitter';
import type {ITabChannel} from './tab-channel';

export interface IBroadcastTabChannelOptions {
    /** 交給 broadcast-channel 的選項（指定傳輸方式之類）；一般不必給 */
    channel?: BroadcastChannelOptions;
    /** 沒收到領導者離開的通知時，每隔多久重新選一次（毫秒），預設 2000。只在不能用 Web Locks 的環境有作用 */
    fallbackIntervalMs?: number;
    /** 選舉時等其他分頁回應的時間（毫秒），預設 1000。只在不能用 Web Locks 的環境有作用 */
    responseTimeMs?: number;
}

export const DEFAULT_FALLBACK_INTERVAL_MS = 2000;
export const DEFAULT_RESPONSE_TIME_MS = 1000;

/** 一組底層的頻道與選舉；`resign()` 之後換一組新的 */
interface ISession {
    channel: BroadcastChannel<unknown>;
    elector: LeaderElector;
}

/**
 * 建立頻道
 * @param name 頻道名稱；同名的實例互通
 * @param options 選項
 */
export const createBroadcastTabChannel = (name: string, options: IBroadcastTabChannelOptions = {}): ITabChannel => {
    const messages = createEmitter<unknown>();
    const duplicates = createEmitter<void>();
    let isClosed = false;

    /** 開一組新的頻道與選舉。選舉是懶的：`awaitLeadership()` 才開始參選 */
    const open = (): ISession => {
        const channel = new BroadcastChannel<unknown>(name, options.channel);
        const elector = createLeaderElection(channel, {
            fallbackInterval: options.fallbackIntervalMs === undefined ? DEFAULT_FALLBACK_INTERVAL_MS : options.fallbackIntervalMs,
            responseTime: options.responseTimeMs === undefined ? DEFAULT_RESPONSE_TIME_MS : options.responseTimeMs,
        });
        channel.addEventListener('message', (message) => messages.emit(message));
        elector.onduplicate = () => duplicates.emit();
        return {channel, elector};
    };

    /**
     * 關掉一組頻道與選舉（關頻道時 broadcast-channel 會先讓它的選舉退出）
     * @param session 要關的那一組
     */
    const shut = (session: ISession): void => {
        session.channel.close().catch(() => undefined);
    };

    let session = open();

    return {
        post(message: unknown): void {
            if (isClosed) return;
            session.channel.postMessage(message).catch(() => undefined);
        },
        onMessage: messages.on,
        awaitLeadership(): Promise<void> {
            const {elector} = session;
            return new Promise<void>((resolve) => {
                if (isClosed) return;
                elector.awaitLeadership().then(() => {
                    // 選舉退出時底層的 Promise 也可能有結果：真的當上、而且還是目前這一組才算數
                    if (!isClosed && session.elector === elector && elector.isLeader) resolve();
                }, () => undefined);
            });
        },
        onDuplicate: duplicates.on,
        resign(): void {
            if (isClosed) return;
            const previous = session;
            session = open();
            shut(previous);
        },
        close(): void {
            if (isClosed) return;
            isClosed = true;
            messages.clear();
            duplicates.clear();
            shut(session);
        },
    };
};
