import type { INestApplication } from '@nestjs/common';
import { invalidReportRequest } from './report-errors.js';

interface ReportHttpRequest {
  method?: string;
  url?: string;
}

const isReportExport = (request: ReportHttpRequest): boolean =>
  /^\/reports\/statistics\/?(?:\?|$)/i.test(request.url ?? '');

/**
 * 报表导出不接受请求体。语法错误的 JSON 在进入路由前就被全局解析器拒绝；
 * 若不在这里映射，客户端会拿到 VALIDATION_ERROR，而 Spec 06 §1 要求任何
 * 请求体都返回 INVALID_REQUEST（与记账写入口的 ingress 处理一致）。
 */
export function installReportIngress(app: INestApplication): void {
  app.use((error: unknown, request: ReportHttpRequest, _response: unknown, next: (error?: unknown) => void) => {
    const status = typeof error === 'object' && error !== null && 'status' in error
      ? error.status
      : undefined;
    if (isReportExport(request) && typeof status === 'number' && status >= 400 && status < 500) {
      next(invalidReportRequest());
      return;
    }
    next(error);
  });
}
