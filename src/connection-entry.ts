/*
 * 只要單一連線（不跨分頁共用）時的入口：`@acrool/sse-broadcast/connection`。
 * 這個入口不含 broadcast-channel。
 */
export type {IBackoff, IBackoffOptions} from './backoff';
export {createBackoff} from './backoff';
export type {ISseConnection, ISseConnectionOptions} from './connection';
export {createSseConnection} from './connection';
export {readJson} from './json';
export type {ISseParser, ISseParserHandlers, ISseParserOptions} from './parser';
export {createSseParser} from './parser';
export type {
    INetwork,
    ISseError,
    ISseEvent,
    ISseRequest,
    ISseRequestContext,
    TOff,
    TSseErrorKind,
    TSseRequestSource,
    TSseStatus,
} from './types';
