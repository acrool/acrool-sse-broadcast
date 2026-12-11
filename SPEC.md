# 規格：@acrool/sse-broadcast

與框架無關的 SSE 連線套件。四個各管一件事的零件，加上一個把它們接起來的組合：

| 零件 | 管的事 | 不管的事 |
|---|---|---|
| 解析（`createSseParser`） | 把文字串流切成事件 | 連線、重連 |
| 退避（`createBackoff`） | 算下一次重試要等多久、還能不能重試 | 計時、連線 |
| 連線（`createSseConnection`） | 一條 fetch 串流：連上、逾時、斷線重連 | 分頁之間的事、事件內容的意義 |
| 頻道（`createBroadcastTabChannel`） | 分頁之間傳訊息、選出一個領導者（broadcast-channel） | SSE |
| 共用連線（`createSharedSse`） | 只有領導者連線，事件轉播給其他分頁；領導者離開時換人接手 | 上面四件事的細節 |

套件不認得任何業務：事件的 `data` 原樣交出，驗證（token 怎麼來、能不能連）由呼叫端的 `request` 決定，記錄由呼叫端訂閱 `onError` 自己送。

改動順序：先改這份規則 → 再寫測試（測試名稱以規則編號開頭）→ 最後改實作。
`src/spec-coverage.spec.ts` 會檢查每個規則編號都至少有一個測試，也會檢查測試沒有指向不存在的規則。

## 名詞

| 名詞 | 意思 |
|---|---|
| 事件 | 伺服器送來的一筆：`{type, data, id}`。`type` 是 `event:` 欄位（沒有就是 `message`），`data` 是字串、不解析 |
| 嘗試 | 發一次請求到它結束（連上後斷線、失敗、逾時）為止 |
| 連上 | 回應是 2xx；有設 `readyEvent` 時還要收到那個事件 |
| 分頁 | 同一個瀏覽器裡、用同一個頻道名稱的每一個實例（分頁、iframe 都算） |
| 領導者 | 分頁之中唯一真的對伺服器連線的那一個；其餘是跟隨者 |

## 解析（PAR）

依 [WHATWG 的 event stream 格式](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream)。

| 編號 | 規則 |
|---|---|
| PAR-001 | 以空白行結束一個事件。行結尾接受 `\n`、`\r\n`、`\r`，可以混用 |
| PAR-002 | 輸入可以切在任何位置：一個事件分成好幾段、一段裡有好幾個事件、`\r\n` 剛好被切開，結果都與一次餵完相同 |
| PAR-003 | 欄位：`event` 是事件的類型（沒有或是空的就是 `message`）；多行 `data` 以 `\n` 相接；`id` 記到下一次被改寫為止（之後的事件都帶著它），含 NUL 的 `id` 忽略；`retry` 只收純數字，回報給 `onRetry`、不產生事件。冒號後的第一個空白去掉；沒有冒號的行整行是欄位名稱、值是空字串；不認得的欄位忽略 |
| PAR-004 | 以 `:` 開頭的行是註解，不產生事件；串流開頭的 BOM 去掉 |
| PAR-005 | 沒有 `data` 欄位的區塊不派發（標準行為）。`emitEmptyEvents` 為真時，有 `event` 欄位的區塊即使沒有 `data` 也派發，`data` 是空字串：給「只送事件名稱當訊號」的伺服器用 |
| PAR-006 | 還沒遇到空白行的區塊不派發；串流在中途結束時，未完成的那一段丟棄 |

## 退避（BKF）

| 編號 | 規則 |
|---|---|
| BKF-001 | 第 n 次重試（從 0 起算）的延遲是 `min(baseDelayMs × 2ⁿ, maxDelayMs)`，再加上它的 0～`jitter` 倍的隨機量，取整數。預設 `baseDelayMs` 1000、`maxDelayMs` 32000、`jitter` 0.1 |
| BKF-002 | 連續給出 `maxRetries` 次（預設 10）之後，`next()` 回 `null`；`reset()` 之後從第 0 次重新算。`maxRetries` 可以是 `Infinity` |
| BKF-003 | `setBaseDelay(ms)` 改寫基礎延遲（伺服器的 `retry:`），仍受 `maxDelayMs` 限制；`reset()` 不會把它改回來 |

## 連線（CON）

狀態：`idle`（還沒開始）→ `connecting`（嘗試中）→ `open`（連上）；失敗後 `waiting`（等重試）或 `failed`（不再自動重試）；`closed`（已關閉，終點）。

| 編號 | 規則 |
|---|---|
| CON-001 | `start()` 才發請求，重複呼叫無作用。請求由 `request` 決定：可以是物件，也可以是函式——函式在**每一次嘗試**都呼叫一次，拿到 `{attempt, lastError, lastEventId, signal}`（`attempt`：第一次是 1，連續失敗 n 次之後的這一次是 n + 1；`lastError` 是上一次失敗的原因），可以是非同步的（換 token 之類的事在這裡做）。預設 `GET`，預設帶 `Accept: text/event-stream`；呼叫端給的 header 優先 |
| CON-002 | `request` 回 `null`：這次不連線、也不重試，狀態 `failed`，錯誤的 `kind` 是 `declined` |
| CON-003 | 嘗試失敗的原因（錯誤的 `kind`）：`request` 丟出例外 → `request`；fetch 失敗、回應沒有 body、讀取串流時出錯 → `network`；回應不是 2xx → `http`（帶 `status`） |
| CON-004 | 連上的定義：沒設 `readyEvent` 時回應 2xx 就算；設了則要收到類型是它的事件才算（那個事件照樣交給監聽函式）。連上後狀態 `open` |
| CON-005 | 連線逾時：一次嘗試開始後 `openTimeoutMs`（預設 20000）內沒連上，中止那個請求，這次嘗試失敗（`timeout`）。0 是不限 |
| CON-006 | 靜默逾時：連上後超過 `idleTimeoutMs` 沒收到任何位元組（註解行也算收到），中止那個請求，這次嘗試失敗（`idle`）。預設 0（不檢查）：伺服器有固定送心跳時才設 |
| CON-007 | 連上之後串流結束，視為斷線，這次嘗試失敗（`ended`）；讀取時出錯是 `network`。兩者都會重連 |
| CON-008 | 每次失敗發出一個錯誤 `{kind, message, status?, cause?, attempt, willRetry, delayMs}`。還能重試：狀態 `waiting`，`delayMs`（BKF-001）之後開始下一次嘗試。重試次數用完（BKF-002）或 `retryOn(error)` 回 `false`：狀態 `failed`，`willRetry` 是 `false` |
| CON-009 | 連上並維持 `stableMs`（預設 5000）之後，連續失敗的次數才歸零：之後斷線的重連從第一級的延遲算起。連上隨即又斷的不算數：延遲繼續加長，不會變成每秒打一次 |
| CON-010 | 記住最後一個事件的 `id`（PAR-003），可由 `lastEventId` 選項給初始值。重連時不是空字串就帶 header `Last-Event-ID`（呼叫端自己給了這個 header 就不蓋），也交給 `request` 函式 |
| CON-011 | 伺服器送的 `retry:` 改寫基礎延遲（BKF-003） |
| CON-012 | 等重試的期間：時間到的時候裝置離線，就留在 `waiting`，離線的時間不消耗重試次數；收到「恢復連線」的通知時立刻開始下一次嘗試，不等剩下的時間 |
| CON-013 | `close()`：中止請求、取消所有計時，狀態 `closed`（監聽函式會收到這一次）。之後不再發出事件與錯誤，`start()`、`reconnect()` 無作用 |
| CON-014 | `reconnect()`：中止目前的嘗試或等待、重試次數歸零、立刻開始新的嘗試。`failed` 時也可以用；`idle`、`closed` 時無作用 |
| CON-015 | 同一時間只有一個請求：新的嘗試開始前，上一個請求已經中止；被中止的請求之後才到的資料不派發 |
| CON-016 | 事件依到達的順序交給 `onEvent`；狀態只在改變時通知。監聽函式丟出例外不影響連線與其他監聽函式 |

## 頻道（CHN）

`createBroadcastTabChannel(name)`：`ITabChannel` 的 broadcast-channel 實作。`createSharedSse` 只認 `ITabChannel` 這個介面。

| 編號 | 規則 |
|---|---|
| CHN-001 | `post()` 的訊息，同名頻道的其他實例收得到，自己收不到 |
| CHN-002 | 同名頻道的實例之中同時只有一個取得領導權；`awaitLeadership()` 在自己取得時才有結果 |
| CHN-003 | 領導者 `close()` 之後，其餘參選的實例之一取得領導權 |
| CHN-004 | `resign()`：放棄領導權，其餘參選的實例之一接手；之後再呼叫 `awaitLeadership()` 是重新參選 |
| CHN-005 | `close()` 之後不再收到訊息；`post()`、`resign()` 無作用、不丟例外；還在等的 `awaitLeadership()` 不再有結果 |

## 共用連線（SHR）

| 編號 | 規則 |
|---|---|
| SHR-001 | `start()` 之後參選，狀態 `connecting`。只有領導者建立連線（CON），跟隨者不發任何請求、不呼叫 `request` |
| SHR-002 | 領導者把收到的每個事件原樣轉播。每個分頁的 `on(type)`、`onEvent()` 都收到同一個事件：領導者那邊 `origin` 是 `server`，其他分頁是 `tab` |
| SHR-003 | 連線的狀態每個分頁都一樣：領導者的狀態改變時轉播，跟隨者的 `status` 跟著變 |
| SHR-004 | 晚加入的分頁：啟動時打招呼，領導者回覆目前的狀態，以及 `replayTypes` 列出的類型各自的最後一個事件；跟隨者把自己還沒收過的類型補發一次（`isReplay` 是 `true`）。`replayTypes` 預設是空的（不補發）：只有「最後一筆就是目前狀態」的事件才適合列進去 |
| SHR-005 | 領導者離開（關閉分頁、`close()`）後，其餘分頁之一接手：建立連線，並以它收過的最後一個事件的 `id` 接續（CON-010）；接手時把狀態與補發用的事件再告訴所有分頁一次 |
| SHR-006 | 頻道回報有兩個領導者時，雙方各自表明身分，分頁編號比較大的那一個讓出（關閉自己的連線、變回跟隨者、重新參選），比較小的維持並重新告知狀態 |
| SHR-007 | `reconnect()`：領導者直接重連（CON-014）；跟隨者轉請領導者重連 |
| SHR-008 | `close()`：關閉自己的連線與頻道，狀態 `closed`，之後不再發出任何事件。其他分頁的狀態不受影響（不會跟著變成 `closed`） |
| SHR-009 | 連線的錯誤（CON-008）只在領導者的 `onError` 發出；跟隨者只看得到狀態 |
| SHR-010 | 頻道上不是這個套件格式的訊息忽略；監聽函式丟出例外不影響轉播與其他監聽函式 |

## 事件的輔助（EVT）

| 編號 | 規則 |
|---|---|
| EVT-001 | `readJson(event)` 把 `data` 當 JSON 解析；不是合法的 JSON 時回 `null`，不丟例外 |

## 測試替身（TST）

入口 `@acrool/sse-broadcast/testing`：給使用端測「自己接這個套件的程式」用，也是套件自己的測試用的同一份。
不依賴任何測試框架；時間（逾時、退避）用測試框架的假計時器控制。

| 編號 | 規則 |
|---|---|
| TST-001 | 假伺服器 `createFakeServer()`：`fetch` 交給 `fetch` 選項，每次呼叫在 `calls` 留下一筆（網址、`init`、不分大小寫的 header），在測試呼叫 `respond(status)` 之前不會有回應。回應之後 `push(text)`、`pushBytes(bytes)` 送資料、`end()` 正常結束串流、`breakStream()` 讓讀取失敗；`failFetch()` 讓還沒回應的請求失敗；`respond(status, false)` 是沒有 body 的回應 |
| TST-002 | 用戶端中止請求時，那一筆的 `isAborted` 為真，還沒回應的請求與等待中的讀取都以 `AbortError` 結束 |
| TST-003 | 假頻道 `createFakeHub()`：`join()` 交出一個 `ITabChannel`。同一個 hub 的頻道互通、自己收不到；訊息不是同步送達，對方拿到的是複本；送過的訊息記在 `messages` |
| TST-004 | 假頻道的領導者依參選（`awaitLeadership()`）的先後決定，同時只有一個；領導者 `close()` 或 `resign()` 之後由下一個參選的接手。`leader` 是目前的領導者 |
| TST-005 | `duplicate(channel)`：讓一個參選中的頻道也當上領導者，並通知所有領導者的 `onDuplicate`；對沒有在參選的頻道呼叫會丟例外 |
| TST-006 | 假連線狀態 `createFakeNetwork()`：交給 `network` 選項，`setOnline()` 切換；從離線變回連線時通知，其餘的切換不通知 |
| TST-007 | `settle()`：讓排隊中的 Promise 回呼都跑完，不推進計時器 |

## 已知的限制

- **共用的前提是同一條串流**：用同一個頻道名稱的分頁會收到同一份事件，所以頻道名稱必須包含「這條串流是誰的」（例如帳號）。
  不同帳號用了同一個名稱，就會收到別人的事件。`channelName` 因此沒有預設值。
- **SHR-006 只在 broadcast-channel 不能用 Web Locks 的環境才會發生**（非 https 的頁面、很舊的瀏覽器）；能用 Web Locks 時領導者一定只有一個。
- **跟隨者不知道領導者是不是還活著**，只知道它最後告知的狀態；換人接手完全依賴頻道的選舉（broadcast-channel）。
- 瀏覽器要支援 fetch 的串流回應（`response.body`）、`AbortController`、`TextDecoder`：Chrome 66 以上。
