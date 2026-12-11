/*
 * 分頁之間的頻道：共用連線（shared-sse）對「傳訊息、選領導者」的全部要求。
 * 這個檔案只有介面；broadcast-channel 的實作在 broadcast-tab-channel.ts，測試用的在 testing/fake-hub.ts。
 */
import type {TOff} from './types';

export interface ITabChannel {
    /**
     * 把訊息送給同名頻道的其他實例（自己收不到）。訊息必須能被結構化複製（純資料）
     * @param message 訊息
     */
    post: (message: unknown) => void;
    /**
     * 訂閱其他實例送來的訊息
     * @param listener 每則訊息呼叫一次
     */
    onMessage: (listener: (message: unknown) => void) => TOff;
    /**
     * 參選，取得領導權時才有結果。沒選上就一直等（領導者離開時接手）；
     * 頻道關閉或自己 `resign()` 之後，先前拿到的 Promise 不再有結果
     */
    awaitLeadership: () => Promise<void>;
    /**
     * 頻道發現同時有兩個領導者時通知（只有領導者會收到）
     * @param listener 發現時呼叫
     */
    onDuplicate: (listener: () => void) => TOff;
    /** 放棄領導權（不是領導者時是退出這一次參選）。要再參選就再呼叫一次 `awaitLeadership()` */
    resign: () => void;
    /** 關閉頻道：放棄領導權、不再收送訊息 */
    close: () => void;
}
