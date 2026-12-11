/*
 * 測試替身的入口：`@acrool/sse-broadcast/testing`（規格：SPEC.md 的 TST）。
 * 給使用端測「自己接這個套件的程式」用；不依賴任何測試框架，也不含 broadcast-channel。
 */
export type {IFakeHub} from './fake-hub';
export {createFakeHub} from './fake-hub';
export type {IFakeNetwork} from './fake-network';
export {createFakeNetwork} from './fake-network';
export type {IFakeCall, IFakeServer} from './fake-server';
export {createFakeServer, settle} from './fake-server';
