# @acrool/sse-broadcast

與框架無關的 SSE（Server-Sent Events）連線：

- **fetch 串流**：可以用 `POST`、自訂 header（`Authorization`），不受 `EventSource` 的限制。
- **自動重連**：指數退避加隨機量、連線逾時、靜默（心跳）逾時、`Last-Event-ID` 接續、離線時暫停。
- **多個分頁共用一條連線**：以 [broadcast-channel](https://github.com/pubkey/broadcast-channel) 選出一個分頁連線，事件轉播給其他分頁；那個分頁關掉時由別的分頁接手。

不依賴 React、Angular、rxjs 或任何框架；唯一的相依是 `broadcast-channel`（只有分頁共用會用到）。
不認得任何業務：事件的內容原樣交出，驗證與記錄由呼叫端決定。規則（有編號）在 [SPEC.md](SPEC.md)。

## 安裝

```bash
yarn add @acrool/sse-broadcast
```

## 用法

### 分頁共用一條連線

```ts
import {createSharedSse, readJson} from '@acrool/sse-broadcast';

const sse = createSharedSse({
    // 同名的分頁共用一條連線、收到同一份事件：名稱要包含「這條串流是誰的」
    channelName: `notifications:${userId}`,
    // 每一次嘗試（含重連）都呼叫一次：token 過期就在這裡換
    request: async ({attempt, lastError}) => {
        const token = await getToken({forceRefresh: lastError?.status === 401});
        if (!token) return null;                       // 回 null：不連，也不重試
        return {
            url: 'https://api.example.com/events',
            method: 'POST',
            headers: {Authorization: `Bearer ${token}`},
        };
    },
});

const off = sse.on('notification', (event) => {
    const payload = readJson<{title: string}>(event);  // data 是字串；要不要當 JSON 自己決定
    if (payload) show(payload.title);
});
sse.onStatus((status) => render(status));              // connecting / open / waiting / failed / closed
sse.onError((error) => logger.warn('sse', error));     // 每次失敗一筆：kind、status、attempt、willRetry、delayMs

sse.start();

// 不用了
off();
sse.close();
```

### 只要單一連線（不跨分頁）

```ts
import {createSseConnection} from '@acrool/sse-broadcast/connection';   // 這個入口不含 broadcast-channel

const connection = createSseConnection({request: {url: '/events'}});
connection.onEvent((event) => console.log(event.type, event.data, event.id));
connection.start();
```

## 每個零件只管一件事

| 零件 | 管的事 | 單獨使用 |
|---|---|---|
| `createSseParser` | 文字串流 → 事件（可以切在任何位置） | 自己有串流來源時 |
| `createBackoff` | 下一次重試等多久、還能不能重試 | 任何需要退避的地方 |
| `createSseConnection` | 一條連線：連上、逾時、斷線重連 | 不需要跨分頁時 |
| `createBroadcastTabChannel` | 分頁之間傳訊息、選領導者 | 其他「只讓一個分頁做」的事 |
| `createSharedSse` | 把上面接起來：領導者連線、轉播、接手 | 一般的入口 |

`createSharedSse` 只認 `ITabChannel` 這個介面：要換掉 broadcast-channel（或在測試裡用假的）就以 `channel` 選項交進去。

## 選項

`createSharedSse` 的選項是下表全部；`createSseConnection` 沒有最後四個。

| 選項 | 預設 | 說明 |
|---|---|---|
| `request` | 必填 | 請求的內容 `{url, method?, headers?, body?, credentials?}`，或回傳它的函式（可以非同步；回 `null` 是不連） |
| `readyEvent` | 無 | 收到這個類型的事件才算連上；沒設則回應 2xx 就算 |
| `emitEmptyEvents` | `false` | 有 `event:` 但沒有 `data:` 的區塊也當成事件（標準行為是不派發） |
| `openTimeoutMs` | `20000` | 這段時間內沒連上就中止、重試；0 是不限 |
| `idleTimeoutMs` | `0` | 連上後這麼久沒收到任何資料（含註解行）就當成斷線；0 是不檢查。伺服器有固定送心跳才設 |
| `stableMs` | `5000` | 連上後維持這麼久，連續失敗的次數才歸零 |
| `backoff` | `{baseDelayMs: 1000, maxDelayMs: 32000, jitter: 0.1, maxRetries: 10}` | 第 n 次重試等 `min(base × 2ⁿ, max)` 再加隨機量；`maxRetries` 可以是 `Infinity` |
| `retryOn` | 全部重試 | `(error) => boolean`：回 `false` 就不再重試（例如 403） |
| `lastEventId` | `''` | 最後一個事件 id 的初始值 |
| `fetch`、`network` | 全域的 | 測試時換掉（見「測試接上這個套件的程式」） |
| `channelName` | 必填 | 頻道名稱。**不同身分不可以用同一個名稱** |
| `replayTypes` | `[]` | 晚加入的分頁要補發最後一筆的事件類型：只適合「最後一筆就是目前狀態」的事件 |
| `channel` | broadcast-channel | 自備的 `ITabChannel` |
| `tabId` | 隨機 | 分頁編號 |

## 狀態與重連

```
idle ──start()──▶ connecting ──連上──▶ open
                     ▲  │失敗              │斷線、逾時
                     │  ▼                   ▼
                     └─ waiting ◀───────────┘      重試用完、retryOn 回 false、request 回 null ──▶ failed
任何狀態 ──close()──▶ closed                        failed ──reconnect()──▶ connecting
```

- 會重連的情況：fetch 失敗、回應不是 2xx、連線逾時、靜默逾時、伺服器結束串流、讀取出錯、`request` 丟出例外。
- 重連時自動帶 `Last-Event-ID`（伺服器有送 `id:` 的話），伺服器的 `retry:` 會改寫基礎延遲。
- 離線時不消耗重試次數，恢復連線時立刻重試。
- `failed` 之後不會自己再試；呼叫 `reconnect()` 重新開始（跟隨者呼叫時會轉請連線中的分頁重連）。

## 測試接上這個套件的程式

`@acrool/sse-broadcast/testing` 提供三個替身，讓你不需要真的伺服器、真的分頁就能測（不依賴任何測試框架；套件自己的測試用的也是這一份）：

| 替身 | 換掉什麼 | 交給哪個選項 |
|---|---|---|
| `createFakeServer()` | 伺服器：由測試決定何時回應、送什麼、何時斷線 | `fetch` |
| `createFakeHub()` | 分頁之間的頻道與選舉：`join()` 一次就是一個分頁 | `channel` |
| `createFakeNetwork()` | 裝置離線／恢復連線 | `network` |

時間（逾時、退避）用測試框架的假計時器；`settle()` 等排隊中的 Promise 跑完。

```ts
import {createSharedSse} from '@acrool/sse-broadcast';
import {createFakeHub, createFakeServer, settle} from '@acrool/sse-broadcast/testing';

it('另一個分頁也收得到通知', async () => {
    const hub = createFakeHub();
    const server = createFakeServer();
    const first = createSharedSse({channelName: 'test', channel: hub.join(), fetch: server.fetch, request: {url: '/events'}});
    const second = createSharedSse({channelName: 'test', channel: hub.join(), fetch: server.fetch, request: {url: '/events'}});
    const received: string[] = [];
    second.on('notification', (event) => received.push(event.data));

    first.start();
    second.start();
    await settle();
    server.last.respond(200);                                    // 只有一個分頁發了請求
    server.last.push('event: notification\ndata: hello\n\n');
    await settle();

    expect(server.calls.length).toBe(1);
    expect(received).toEqual(['hello']);

    server.last.end();                                           // 伺服器斷線 → 會重連
    await settle();
    expect(first.status).toBe('waiting');
});
```

假伺服器每一筆請求（`server.calls`、`server.last`）可以檢查 `url`、`init`、`headers`、`isAborted`，並以 `respond()`、`push()`、`end()`、`breakStream()`、`failFetch()` 控制；
假頻道另有 `leader`、`messages` 與 `duplicate()`（製造兩個領導者）。規則在 [SPEC.md](SPEC.md) 的 TST。

## 開發

```bash
yarn install
yarn test         # 單元測試（名稱以規則編號開頭）
yarn typecheck
yarn lint
yarn build        # dist/：ES module 與型別
yarn dev          # http://localhost:4341 示範頁：開多個分頁看共用、重連、接手
```

改動順序：先改 [SPEC.md](SPEC.md) 的規則 → 再寫測試 → 最後改實作。

產出物的目標是 Chrome 76 以上；需要 fetch 的串流回應、`AbortController`、`TextDecoder`。

## 發布

版本號、`CHANGELOG.md`、release commit 與 tag 由 [standard-version](https://github.com/conventional-changelog/standard-version) 依 commit 訊息產生：

```bash
yarn release:patch                   # 或 release:minor、release:major、release:alpha
git push --follow-tags origin main
npm publish                          # 發布前會自動跑測試與打包（prepublishOnly）
```

## License

MIT © [Acrool](https://github.com/acrool)
