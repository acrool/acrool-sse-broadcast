/*
 * 分頁共用的 SSE 連線（規格：SPEC.md 的 SHR）。
 * 只管「誰連線、怎麼把事件與狀態分給每個分頁」：連線的細節在 connection.ts，傳訊息與選領導者在 ITabChannel。
 */
import {createBroadcastTabChannel} from './broadcast-tab-channel';
import {createSseConnection, type ISseConnection, type ISseConnectionOptions} from './connection';
import {createEmitter, type IEmitter} from './emitter';
import type {ITabChannel} from './tab-channel';
import type {ISseError, ISseEvent, TOff, TSseStatus} from './types';

/** 交給監聽函式的事件 */
export interface ISharedSseEvent extends ISseEvent {
    /** `server`：這個分頁自己的連線收到的；`tab`：領導者轉播來的 */
    origin: 'server' | 'tab';
    /** 是不是晚加入時補發的舊事件（SHR-004） */
    isReplay: boolean;
}

export interface ISharedSseOptions extends ISseConnectionOptions {
    /**
     * 頻道名稱：同一個名稱的分頁共用一條連線、收到同一份事件。
     * 必須包含「這條串流是誰的」（例如帳號）：不同身分用了同一個名稱會收到彼此的事件
     */
    channelName: string;
    /** 自備的頻道；沒給就以 `channelName` 建立 broadcast-channel 的頻道。交進來之後由這個物件負責關閉 */
    channel?: ITabChannel;
    /** 晚加入的分頁要補發最後一筆的事件類型（SHR-004）；預設不補發 */
    replayTypes?: string[];
    /** 分頁編號（SHR-006 用來決定誰讓出）；預設隨機產生 */
    tabId?: string;
}

export interface ISharedSse {
    /** 共用連線目前的狀態（每個分頁都一樣，SHR-003） */
    readonly status: TSseStatus;
    /** 這個分頁是不是真的對伺服器連線的那一個 */
    readonly isLeader: boolean;
    /** 開始：參選，選上的分頁建立連線（SHR-001） */
    start: () => void;
    /** 重新連線（SHR-007） */
    reconnect: () => void;
    /** 關閉（SHR-008）。關閉後這個物件不能再用 */
    close: () => void;
    /**
     * 訂閱某一個類型的事件
     * @param type 事件的類型（`event:` 欄位；沒有這個欄位的事件是 `message`）
     * @param listener 每個事件呼叫一次
     */
    on: (type: string, listener: (event: ISharedSseEvent) => void) => TOff;
    /**
     * 訂閱所有事件
     * @param listener 每個事件呼叫一次
     */
    onEvent: (listener: (event: ISharedSseEvent) => void) => TOff;
    /**
     * 訂閱狀態的改變
     * @param listener 狀態改變時呼叫
     */
    onStatus: (listener: (status: TSseStatus) => void) => TOff;
    /**
     * 訂閱連線的錯誤；只有領導者會發出（SHR-009）
     * @param listener 每次失敗呼叫一次
     */
    onError: (listener: (error: ISseError) => void) => TOff;
}

/** 分頁之間的訊息。`from` 是送出的分頁編號 */
type TMessage =
    /** 跟隨者啟動：請領導者告知狀態 */
    | {kind: 'hello'; from: string}
    /** 跟隨者請領導者重連 */
    | {kind: 'reconnect'; from: string}
    /** 領導者在有兩個領導者時表明身分 */
    | {kind: 'claim'; from: string}
    /** 領導者轉播一個事件 */
    | {kind: 'event'; from: string; event: ISseEvent}
    /** 領導者告知狀態；`events` 是補發用的事件（只有回覆打招呼與接手時才有內容） */
    | {kind: 'state'; from: string; status: TSseStatus; events: ISseEvent[]};

/** 領導者會告知的狀態（`idle`、`closed` 是各分頁自己的事，不轉播） */
const SHARED_STATUSES: TSseStatus[] = ['connecting', 'open', 'waiting', 'failed'];

/**
 * 是不是事件的形狀
 * @param value 要檢查的值
 */
const isEvent = (value: unknown): value is ISseEvent => {
    if (typeof value !== 'object' || value === null) return false;
    const event = value as Record<string, unknown>;
    return typeof event.type === 'string' && typeof event.data === 'string' && typeof event.id === 'string';
};

/**
 * 是不是這個套件的訊息（SHR-010：頻道上可能有別人的訊息）
 * @param value 要檢查的值
 */
const isMessage = (value: unknown): value is TMessage => {
    if (typeof value !== 'object' || value === null) return false;
    const message = value as Record<string, unknown>;
    if (typeof message.from !== 'string') return false;

    switch (message.kind) {
        case 'hello':
        case 'reconnect':
        case 'claim':
            return true;
        case 'event':
            return isEvent(message.event);
        case 'state':
            return SHARED_STATUSES.indexOf(message.status as TSseStatus) >= 0
                && Array.isArray(message.events)
                && message.events.every(isEvent);
        default:
            return false;
    }
};

/** 產生分頁編號 */
const createTabId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * 建立分頁共用的連線。建立時不做任何事，`start()` 才開始
 * @param options 選項：頻道名稱加上連線的選項
 */
export const createSharedSse = (options: ISharedSseOptions): ISharedSse => {
    const {channelName, channel: givenChannel, replayTypes = [], tabId = createTabId(), ...connectionOptions} = options;

    const allEvents = createEmitter<ISharedSseEvent>();
    const eventsByType = new Map<string, IEmitter<ISharedSseEvent>>();
    const statuses = createEmitter<TSseStatus>();
    const errors = createEmitter<ISseError>();

    let status: TSseStatus = 'idle';
    let isLeader = false;
    let channel: ITabChannel | null = null;
    /** 領導者才有 */
    let connection: ISseConnection | null = null;
    /** 收過的最後一個事件 id：接手時從這裡接續（SHR-005） */
    let lastEventId = connectionOptions.lastEventId || '';
    /** `replayTypes` 各類型的最後一個事件 */
    const lastByType = new Map<string, ISseEvent>();

    /**
     * 改變狀態並通知（沒變就不通知）
     * @param next 新的狀態
     */
    const setStatus = (next: TSseStatus): void => {
        if (status === next) return;
        status = next;
        statuses.emit(next);
    };

    /**
     * 送出訊息；頻道已關閉時不做事
     * @param message 訊息
     */
    const post = (message: TMessage): void => {
        if (channel) channel.post(message);
    };

    /**
     * 領導者告知狀態
     * @param withEvents 要不要附上補發用的事件
     */
    const postState = (withEvents: boolean): void => {
        if (SHARED_STATUSES.indexOf(status) < 0) return;
        post({kind: 'state', from: tabId, status, events: withEvents ? Array.from(lastByType.values()) : []});
    };

    /**
     * 記下事件的 id 與補發用的最後一筆
     * @param event 事件
     */
    const remember = (event: ISseEvent): void => {
        lastEventId = event.id;
        if (replayTypes.indexOf(event.type) >= 0) lastByType.set(event.type, event);
    };

    /**
     * 把事件交給這個分頁的監聽函式
     * @param event 事件
     * @param origin 來源
     * @param isReplay 是不是補發的
     */
    const deliver = (event: ISseEvent, origin: 'server' | 'tab', isReplay: boolean): void => {
        const shared: ISharedSseEvent = {type: event.type, data: event.data, id: event.id, origin, isReplay};
        allEvents.emit(shared);
        const typed = eventsByType.get(event.type);
        if (typed) typed.emit(shared);
    };

    /** 當上領導者：建立連線，並把狀態與補發用的事件告訴所有分頁（SHR-005） */
    const takeLead = (): void => {
        isLeader = true;
        const own = createSseConnection({...connectionOptions, lastEventId});
        connection = own;

        own.onEvent((event) => {
            if (connection !== own) return;
            remember(event);
            post({kind: 'event', from: tabId, event});
            deliver(event, 'server', false);
        });
        own.onError((error) => {
            if (connection === own) errors.emit(error);
        });
        own.start();
        own.onStatus((next) => {
            if (connection !== own) return;
            setStatus(next);
            postState(false);
        });
        setStatus(own.status);
        postState(true);
    };

    /** 參選；選上時頻道還是同一個、也還沒關閉才算數 */
    const campaign = (): void => {
        const target = channel;
        if (!target) return;
        void target.awaitLeadership().then(() => {
            if (channel === target && !isLeader) takeLead();
        });
    };

    /** 讓出領導權（SHR-006）：關閉自己的連線、變回跟隨者、重新參選 */
    const yieldLead = (): void => {
        const own = connection;
        connection = null;
        isLeader = false;
        if (own) own.close();
        setStatus('connecting');
        if (!channel) return;
        channel.resign();
        campaign();
        post({kind: 'hello', from: tabId});
    };

    /**
     * 收到其他分頁的訊息
     * @param raw 訊息
     */
    const handleMessage = (raw: unknown): void => {
        if (!isMessage(raw) || raw.from === tabId) return;

        if (isLeader) {
            switch (raw.kind) {
                case 'hello':
                    postState(true);
                    break;
                case 'reconnect':
                    if (connection) connection.reconnect();
                    break;
                case 'claim':
                    // 編號小的留下：對方比我小就讓出，否則回覆自己的身分讓對方讓出
                    if (raw.from < tabId) yieldLead();
                    else post({kind: 'claim', from: tabId});
                    break;
                default:
                    break;
            }
            return;
        }

        switch (raw.kind) {
            case 'event':
                remember(raw.event);
                deliver(raw.event, 'tab', false);
                break;
            case 'state':
                raw.events.forEach((event) => {
                    // 只補自己要的、而且還沒收過的類型（SHR-004）
                    if (replayTypes.indexOf(event.type) < 0 || lastByType.has(event.type)) return;
                    lastByType.set(event.type, event);
                    deliver(event, 'tab', true);
                });
                setStatus(raw.status);
                break;
            default:
                break;
        }
    };

    /** 頻道回報有兩個領導者：表明身分，由編號決定誰留下（SHR-006） */
    const handleDuplicate = (): void => {
        if (isLeader) post({kind: 'claim', from: tabId});
    };

    return {
        get status(): TSseStatus {
            return status;
        },
        get isLeader(): boolean {
            return isLeader;
        },
        start(): void {
            if (status !== 'idle') return;
            const opened = givenChannel || createBroadcastTabChannel(channelName);
            channel = opened;
            opened.onMessage(handleMessage);
            opened.onDuplicate(handleDuplicate);
            setStatus('connecting');
            post({kind: 'hello', from: tabId});
            campaign();
        },
        reconnect(): void {
            if (status === 'idle' || status === 'closed') return;
            if (connection) connection.reconnect();
            else post({kind: 'reconnect', from: tabId});
        },
        close(): void {
            if (status === 'closed') return;
            const own = connection;
            const opened = channel || givenChannel;
            // 先放掉頻道：關閉連線時的狀態不轉播給其他分頁（SHR-008）
            connection = null;
            channel = null;
            isLeader = false;
            if (own) own.close();
            if (opened) opened.close();
            setStatus('closed');
            allEvents.clear();
            eventsByType.clear();
            statuses.clear();
            errors.clear();
        },
        on(type: string, listener: (event: ISharedSseEvent) => void): TOff {
            let typed = eventsByType.get(type);
            if (!typed) {
                typed = createEmitter<ISharedSseEvent>();
                eventsByType.set(type, typed);
            }
            return typed.on(listener);
        },
        onEvent: allEvents.on,
        onStatus: statuses.on,
        onError: errors.on,
    };
};
