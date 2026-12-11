/*
 * 完整的入口：單一連線的全部，加上分頁共用（broadcast-channel）。
 */
export type {IBroadcastTabChannelOptions} from './broadcast-tab-channel';
export {createBroadcastTabChannel} from './broadcast-tab-channel';
export * from './connection-entry';
export type {ISharedSse, ISharedSseEvent, ISharedSseOptions} from './shared-sse';
export {createSharedSse} from './shared-sse';
export type {ITabChannel} from './tab-channel';
