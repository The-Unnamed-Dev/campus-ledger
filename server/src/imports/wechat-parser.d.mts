import type { WechatParseResult } from './import-types.js';
export function parseWechatWorkbook(input: Buffer, options: { maxAmountMinor: string }): Promise<WechatParseResult>;
