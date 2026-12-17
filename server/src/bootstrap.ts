import { ValidationPipe, type INestApplication, type ValidationPipeOptions } from '@nestjs/common';
import { AllExceptionsFilter } from './common/http/all-exceptions.filter.js';
import { ResponseInterceptor } from './common/http/response.interceptor.js';
import { validationExceptionFactory } from './common/http/validation.js';
import { installLedgerIngress } from './ledger/ledger-ingress.js';
import { installReportIngress } from './reports/report-ingress.js';
import { installAuthIngress } from './auth/auth-ingress.js';
import { installRequestTracking } from './common/http/request-id.js';

/**
 * 全局校验选项。单独导出，测试里断言「测试应用用的是同一套规则」。
 */
export const VALIDATION_PIPE_OPTIONS: ValidationPipeOptions = {
  // 剥离未在 DTO 中声明的字段
  whitelist: true,
  // 出现未声明字段直接拒绝，而不是静默丢弃
  forbidNonWhitelisted: true,
  // 拒绝没有任何校验装饰器的对象，防止「传了对象就放行」
  forbidUnknownValues: true,
  transform: true,
  validationError: { target: false, value: false },
  exceptionFactory: validationExceptionFactory,
};

/**
 * 应用级装配。main.ts 与每个测试应用都必须走这个函数，
 * 否则测试跑的是另一套没有校验和统一错误格式的应用，绿灯没有意义。
 */
export function configureApp(app: INestApplication): void {
  installRequestTracking(app);
  app.use((req: { url: string }, res: { setHeader(name: string, value: string): void }, next: () => void) => {
    // 先于 JSON 解析器设置，解析失败的 400 也带 no-store（Spec 10 §12 对 /game 同样要求）。
    if (/^\/(?:users|imports|subscriptions|planned-expenses|game|ai|admin\/(?:backups|account-exports|backup-export))(?:\/|\?|$)/i.test(req.url)) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  installAuthIngress(app);
  installLedgerIngress(app);
  installReportIngress(app);
  app.useGlobalPipes(new ValidationPipe(VALIDATION_PIPE_OPTIONS));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.enableShutdownHooks();
}
