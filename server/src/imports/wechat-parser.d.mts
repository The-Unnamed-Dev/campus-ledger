import type { WechatParseResult } from './import-types.js';
export const WECHAT_RESULT_LIMITS: Readonly<{ resolvedCharacters: number; resultBytes: number }>;
export function parseWechatWorkbook(input: Buffer, options: { maxAmountMinor: string }): Promise<WechatParseResult>;
