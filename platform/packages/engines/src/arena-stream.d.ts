// 声明文件（2026-12-06）：arena-stream.ts 原文丢失，行为实现见 arena-stream.js。
export type ArenaStreamChannel = string;
export type ArenaStreamFrame = any;
export interface ArenaStreamOptions {
  maxLineLength?: number;
  [key: string]: unknown;
}
export declare class ArenaStreamError extends Error {
  constructor(detail: string);
}
export declare function parseArenaStream(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options?: ArenaStreamOptions,
): AsyncGenerator<ArenaStreamFrame, void, unknown>;
