import {createSharedSse, readJson} from '../src/index';

/*
 * 示範頁：開好幾個分頁看——只有一個分頁真的連線、其他分頁收到轉播、
 * 伺服器切斷後自動重連、關掉連線中的那個分頁後由別的分頁接手。
 */

/**
 * 取得頁面上的元素
 * @param id 元素的 id
 */
const element = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

/**
 * 在記錄清單最上面加一行
 * @param text 內容
 */
const log = (text: string): void => {
    const item = document.createElement('li');
    item.textContent = `${new Date().toISOString().slice(11, 23)} ${text}`;
    element('log').prepend(item);
};

const tabId = `tab-${Math.random().toString(36).slice(2, 6)}`;
let tickCount = 0;

const sse = createSharedSse({
    // 實際使用時名稱要包含「這條串流是誰的」（例如帳號）
    channelName: 'sse-broadcast-demo:user-1',
    tabId,
    readyEvent: 'connected',
    replayTypes: ['tick'],
    backoff: {baseDelayMs: 500, maxDelayMs: 4000, maxRetries: 6},
    idleTimeoutMs: 8000,
    // 每一次嘗試都呼叫：換 token 之類的事放這裡
    request: ({attempt, lastError}) => {
        log(`request() attempt=${attempt} lastError=${lastError ? lastError.kind : 'none'}`);
        return {url: '/sse', method: 'POST', headers: {Authorization: `Bearer demo-token-${attempt}`}};
    },
});

/** 把角色與狀態畫到頁面上 */
const render = (): void => {
    element('role').textContent = sse.isLeader ? 'leader（真的連線的分頁）' : 'follower（收轉播）';
    element('status').textContent = sse.status;
};

sse.onStatus((status) => {
    log(`status → ${status}`);
    render();
});
sse.onError((error) => {
    log(`error ${error.kind}${error.status ? ` ${error.status}` : ''} attempt=${error.attempt} willRetry=${error.willRetry} delayMs=${error.delayMs}`);
});
sse.on('connected', (event) => {
    log(`connected ${event.data}`);
    render();
});
sse.on('tick', (event) => {
    const data = readJson<{serial: number}>(event);
    tickCount += 1;
    element('tick-count').textContent = String(tickCount);
    element('last-tick').textContent = `#${data ? data.serial : '?'}（id ${event.id}，${event.origin}${event.isReplay ? '，補發' : ''}）`;
    render();
});

element('tab-id').textContent = tabId;
element('reconnect').addEventListener('click', () => sse.reconnect());
element('close').addEventListener('click', () => {
    sse.close();
    render();
});
element('drop').addEventListener('click', () => void fetch('/sse/drop', {method: 'POST'}));
element('refuse').addEventListener('click', () => void fetch('/sse/refuse', {method: 'POST'}));

setInterval(() => {
    void fetch('/sse/stats').then((response) => response.json()).then((stats: {streams: number; connects: number; isRefusing: boolean}) => {
        element('server-stats').textContent = `連線數 ${stats.streams}，累計被連 ${stats.connects} 次${stats.isRefusing ? '，拒絕中' : ''}`;
    });
}, 1000);

render();
sse.start();
render();

// 給測試與除錯用：從主控台看得到
Object.assign(globalThis, {__sse: sse, __tabId: tabId});
