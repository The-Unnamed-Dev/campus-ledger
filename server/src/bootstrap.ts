import { BadRequestException, ValidationPipe, type INestApplication, type ValidationPipeOptions } from '@nestjs/common';
import { ErrorCode } from './common/errors/error-codes.js';
import { AllExceptionsFilter } from './common/http/all-exceptions.filter.js';
import { ResponseInterceptor } from './common/http/response.interceptor.js';
import { validationExceptionFactory } from './common/http/validation.js';
import { installAuthIngress } from './auth/auth-ingress.js';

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
  validationError: { target: true, value: false },
  exceptionFactory: validationExceptionFactory,
};

/**
 * 应用级装配。main.ts 与每个测试应用都必须走这个函数，
 * 否则测试跑的是另一套没有校验和统一错误格式的应用，绿灯没有意义。
 */
export function configureApp(app: INestApplication): void {
  app.use((req: { url: string }, res: { setHeader(name: string, value: string): void }, next: () => void) => {
    if (/^\/users(?:\/|\?|$)/i.test(req.url)) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  installAuthIngress(app);
  const parserApp = app as INestApplication & { useBodyParser?: (type: 'json', rawBody: boolean) => unknown };
  parserApp.useBodyParser?.('json', true);
  app.use((request: { method?: string; url?: string; body?: unknown }, _response: unknown, next: (error?: unknown) => void) => {
    if (request.method === 'POST' && /^\/ledger\/entries\/?(?:\?|$)/i.test(request.url ?? '') &&
      typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body)) {
      const allowed = new Set(['amount', 'direction', 'categoryId', 'occurredOn', 'note']);
      const unknown = Object.keys(request.body).filter((name) => !allowed.has(name));
      if (unknown.length) {
        next(new BadRequestException({ code: ErrorCode.INVALID_REQUEST, message: '璇锋眰浣撳瓧娈垫棤鏁堢或伪造',
          details: unknown.map((path) => ({ path, constraints: ['whitelistValidation'] })) }));
        return;
      }
    }
    next();
  });
  app.useGlobalPipes(new ValidationPipe(VALIDATION_PIPE_OPTIONS));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.enableShutdownHooks();
}
