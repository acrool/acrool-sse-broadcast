import {defineConfig} from 'vitest/config';

// 產出物是給打包工具用的 ES module：三個入口（含分頁共用的完整版、只有單一連線的版本、測試替身），broadcast-channel 不打包進來
export default defineConfig({
    build: {
        target: ['chrome76'],
        minify: false,
        sourcemap: true,
        lib: {
            entry: {index: 'src/index.ts', 'connection-entry': 'src/connection-entry.ts', testing: 'src/testing/index.ts'},
            formats: ['es'],
        },
        rolldownOptions: {external: ['broadcast-channel']},
    },
    test: {
        environment: 'node',
        include: ['src/**/*.spec.ts'],
    },
});
