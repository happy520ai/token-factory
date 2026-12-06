// 声明文件（2026-12-06）：arena.ts 原文丢失，行为实现见 arena.js（由 server.cjs 切片还原）。
// 这里只声明 server 侧用到的形状；内部实现不依赖类型。
export type ArenaChannelResult = any;
export interface ArenaEvaluationInput { [key: string]: any }
export interface ArenaEvaluationOptions { [key: string]: any }
export interface ArenaEvaluationResult { [key: string]: any }
export interface ArenaSession { [key: string]: any }
export type ArenaClientErrorCode = string;
export interface ArenaClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxLineLength?: number;
  [key: string]: unknown;
}
export declare class ArenaClient {
  constructor(options?: ArenaClientOptions);
  readonly baseUrl?: string;
  [key: string]: any;
}
export declare class ArenaClientError extends Error {
  readonly code: ArenaClientErrorCode;
  readonly status?: number;
  constructor(code: ArenaClientErrorCode, message: string, status?: number);
}
