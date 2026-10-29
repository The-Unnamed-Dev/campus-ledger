import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ErrorCode, type ErrorResponseBody } from '../errors/error-codes.js';
import { describeException } from '../logging/exception-detail.js';
import { redactSensitive } from '../logging/redact.js';

interface HttpResponseLike {
  status(code: number): { json(body: unknown): void };
}

interface StructuredPayload {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

function isStructuredPayload(payload: unknown): payload is StructuredPayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'code' in payload &&
    typeof (payload as { code: unknown }).code === 'string'
  );
}

/**
 * 全局异常出口。所有响应体都从这里产出，避免各 Controller 各写一套。
 *
 * 原则：5xx 只回笼统文案，堆栈与内部细节只进日志。
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<HttpResponseLike>();
    const { status, body } = toErrorResponse(exception);

    if (status >= 500) {
      // 日志一律先脱敏：驱动与 Prisma 的异常文本可能带连接串、账号，
      // 而堆栈是排查 500 的唯一线索，所以擦除凭据而不是丢掉堆栈
      // （spec_01 第 6.5 节）。
      if (exception instanceof HttpException) {
        // 预期内的 5xx（例如就绪探针的 503）只记一行，不打堆栈：
        // 探针会被高频调用，堆栈会把日志刷满，也会淹没真正的未处理异常。
        this.logger.warn(
          redactSensitive(`${status} ${body.error.code}：${body.error.message}`),
        );
      } else {
        // 展开 cause 链再脱敏：真实原因常在被包装的下一层，且往往才是带连接串的那层。
        this.logger.error(
          `未处理异常，已返回 ${status}`,
          redactSensitive(describeException(exception)),
        );
      }
    }

    response.status(status).json(body);
  }
}

export function toErrorResponse(exception: unknown): { status: number; body: ErrorResponseBody } {
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const payload = exception.getResponse();

    if (isStructuredPayload(payload)) {
      return {
        status,
        body: {
          error: {
            code: payload.code,
            message: payload.message,
            ...(payload.details === undefined ? {} : { details: payload.details }),
          },
        },
      };
    }

    const message = typeof payload === 'string' ? payload : exception.message;

    switch (status) {
      case 400:
        // 输入校验失败不会走到这里：ValidationPipe 的 exceptionFactory 产出带 code 的
        // 结构化载荷（见 common/http/validation.ts），在函数开头就被识别。
        // 能落到这个分支的 400 都是业务代码主动抛出的，必须保留原文案——
        // 改写成固定的「校验失败」会让调用方和日志同时失去真实原因。
        return { status, body: { error: { code: ErrorCode.HTTP_ERROR, message } } };
      case 404:
        // 与 400 不同，这里刻意用固定文案：回显「哪个资源不存在」会变成
        // 资源枚举的探测手段。需要区分时由业务在 details 里给可公开的提示。
        return {
          status,
          body: { error: { code: ErrorCode.NOT_FOUND, message: '请求的资源不存在' } },
        };
      case 503:
        return {
          status,
          body: { error: { code: ErrorCode.NOT_READY, message: '服务尚未就绪' } },
        };
      default:
        return status >= 500
          ? {
              status,
              body: { error: { code: ErrorCode.INTERNAL_ERROR, message: '服务器内部错误' } },
            }
          : { status, body: { error: { code: ErrorCode.HTTP_ERROR, message } } };
    }
  }

  return {
    status: 500,
    body: { error: { code: ErrorCode.INTERNAL_ERROR, message: '服务器内部错误' } },
  };
}
