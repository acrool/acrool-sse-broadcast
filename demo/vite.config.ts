import type {ServerResponse} from 'node:http';

import {defineConfig, type Plugin} from 'vite';

/*
 * 示範頁的開發伺服器，內含一個假的 SSE 端點，用來在真的瀏覽器裡看多個分頁共用一條連線：
 *   POST /sse          事件串流：先送 connected，之後每秒一個 tick（帶 id），每 5 秒一行註解當心跳
 *   POST /sse/drop     伺服器切斷所有連線（看重連）
 *   POST /sse/refuse   之後的連線一律回 503；再呼叫一次恢復（看退避）
 *   GET  /sse/stats    目前有幾條連線、總共被連了幾次
 */
const fakeSseServer = (): Plugin => {
    const streams = new Set<ServerResponse>();
    let serial = 0;
    let connects = 0;
    let isRefusing = false;

    /**
     * 回一段 JSON
     * @param res 回應
     * @param body 內容
     */
    const json = (res: ServerResponse, body: unknown): void => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
    };

    return {
        name: 'sse-broadcast-demo-server',
        configureServer(server) {
            const ticker = setInterval(() => {
                serial += 1;
                streams.forEach((res) => {
                    res.write(`id: ${serial}\nevent: tick\ndata: ${JSON.stringify({serial, at: new Date().toISOString()})}\n\n`);
                    if (serial % 5 === 0) res.write(': heartbeat\n\n');
                });
            }, 1000);
            server.httpServer?.on('close', () => clearInterval(ticker));

            server.middlewares.use((req, res, next) => {
                const url = (req.url || '').split('?')[0];

                if (url === '/sse/stats') {
                    json(res, {streams: streams.size, connects, isRefusing});
                    return;
                }
                if (url === '/sse/drop') {
                    streams.forEach((stream) => stream.end());
                    streams.clear();
                    json(res, {dropped: true});
                    return;
                }
                if (url === '/sse/refuse') {
                    isRefusing = !isRefusing;
                    json(res, {isRefusing});
                    return;
                }
                if (url !== '/sse') {
                    next();
                    return;
                }

                connects += 1;
                if (isRefusing) {
                    res.statusCode = 503;
                    res.end('refused');
                    return;
                }
                res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
                res.write(`event: connected\ndata: ${JSON.stringify({lastEventId: req.headers['last-event-id'] || null, authorization: req.headers.authorization || null})}\n\n`);
                streams.add(res);
                req.on('close', () => streams.delete(res));
            });
        },
    };
};

export default defineConfig({
    root: __dirname,
    server: {port: 4341, strictPort: true},
    plugins: [fakeSseServer()],
});
