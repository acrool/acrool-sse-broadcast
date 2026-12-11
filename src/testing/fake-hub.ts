/*
 * 測試用的假頻道（規格：SPEC.md 的 TST-003～005）：同一個 hub 交出的頻道互相收得到訊息，領導者由 hub 依參選的先後決定。
 * 訊息在下一個 microtask 送達（與真的頻道一樣不是同步的），測試以 `settle()` 等它。
 */
import type {ITabChannel} from '../tab-channel';
import type {TOff} from '../types';

export interface IFakeHub {
    /** 加入一個新的分頁 */
    join: () => ITabChannel;
    /** 目前的領導者；沒有則 null */
    readonly leader: ITabChannel | null;
    /** 到目前為止經過頻道的每一則訊息 */
    readonly messages: unknown[];
    /**
     * 製造「兩個領導者」：讓這個參選中的頻道也當上領導者，並通知雙方
     * @param channel 要多當上領導者的那一個
     */
    duplicate: (channel: ITabChannel) => void;
}

interface IMember {
    channel: ITabChannel;
    isClosed: boolean;
    isLeader: boolean;
    /** 參選中：取得領導權時要呼叫的 resolve */
    campaign: (() => void) | null;
    messageListeners: Array<(message: unknown) => void>;
    duplicateListeners: Array<() => void>;
}

/** 建立一個假的頻道群組 */
export const createFakeHub = (): IFakeHub => {
    const members: IMember[] = [];
    /** 參選的先後 */
    let queue: IMember[] = [];
    const messages: unknown[] = [];

    /** 沒有領導者時，讓最早參選的那一個當上 */
    const elect = (): void => {
        if (members.some((member) => member.isLeader)) return;
        const next = queue.shift();
        if (next) promote(next);
    };

    /**
     * 讓一個成員當上領導者
     * @param member 成員
     */
    const promote = (member: IMember): void => {
        const resolve = member.campaign;
        member.campaign = null;
        member.isLeader = true;
        queue = queue.filter((item) => item !== member);
        if (resolve) resolve();
    };

    /**
     * 讓一個成員退出（放棄領導權或這一次參選），然後重新選
     * @param member 成員
     */
    const withdraw = (member: IMember): void => {
        member.isLeader = false;
        member.campaign = null;
        queue = queue.filter((item) => item !== member);
        elect();
    };

    /**
     * 訂閱清單的共用寫法
     * @param list 清單
     * @param listener 監聽函式
     */
    const subscribe = <T>(list: T[], listener: T): TOff => {
        list.push(listener);
        return () => {
            const index = list.indexOf(listener);
            if (index >= 0) list.splice(index, 1);
        };
    };

    return {
        join(): ITabChannel {
            const member: IMember = {
                channel: null as unknown as ITabChannel,
                isClosed: false,
                isLeader: false,
                campaign: null,
                messageListeners: [],
                duplicateListeners: [],
            };
            member.channel = {
                post: (message) => {
                    if (member.isClosed) return;
                    // 模擬結構化複製：對方拿到的是另一份
                    const copy: unknown = JSON.parse(JSON.stringify(message));
                    messages.push(copy);
                    void Promise.resolve().then(() => {
                        members.forEach((other) => {
                            if (other === member || other.isClosed) return;
                            other.messageListeners.slice().forEach((listener) => listener(copy));
                        });
                    });
                },
                onMessage: (listener) => subscribe(member.messageListeners, listener),
                awaitLeadership: () => new Promise<void>((resolve) => {
                    if (member.isClosed) return;
                    member.campaign = resolve;
                    if (queue.indexOf(member) < 0) queue.push(member);
                    elect();
                }),
                onDuplicate: (listener) => subscribe(member.duplicateListeners, listener),
                resign: () => {
                    if (!member.isClosed) withdraw(member);
                },
                close: () => {
                    if (member.isClosed) return;
                    member.isClosed = true;
                    withdraw(member);
                },
            };
            members.push(member);
            return member.channel;
        },
        get leader(): ITabChannel | null {
            const found = members.filter((member) => member.isLeader)[0];
            return found ? found.channel : null;
        },
        messages,
        duplicate(channel: ITabChannel): void {
            const target = members.filter((member) => member.channel === channel)[0];
            if (!target || !target.campaign) throw new Error('duplicate(): the channel is not campaigning');
            promote(target);
            members.forEach((member) => {
                if (member.isLeader) member.duplicateListeners.slice().forEach((listener) => listener());
            });
        },
    };
};
