/**
 * 显式标记「已由处理器直接写出的原始响应」。
 *
 * 只有报表文件这类二进制响应会设置该标记；成功 JSON 仍由 ResponseInterceptor
 * 包装为 { data: ... }。用 Symbol 挂在 response 上，避免引入额外的全局元数据。
 */
export const RAW_RESPONSE = Symbol('campus-ledger:raw-response');

export interface RawResponseMarker {
  [RAW_RESPONSE]?: true;
}

export function markRawResponse(response: RawResponseMarker): void {
  response[RAW_RESPONSE] = true;
}
