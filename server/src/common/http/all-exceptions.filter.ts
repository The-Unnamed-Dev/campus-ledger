import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ErrorCode, type ErrorResponseBody } from '../errors/error-codes.js';
import { NotReadyException } from '../errors/not-ready.exception.js';
import { describeException } from '../logging/exception-detail.js';
import { redactSensitive } from '../logging/redact.js';
import { getRequestId } from './request-id.js';

interface HttpResponseLike {
  status(code: number): { json(body: unknown): void };
  setHeader?(name: string, value: string): unknown;
}

interface StructuredPayload {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

/** 4xx 允许透传的码：只认这些，其余一律归为 HTTP_ERROR。 */
const CLIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  ErrorCode.ADMIN_USER_INVALID,
  ErrorCode.ADMIN_USER_CONFLICT,
  ErrorCode.ADMIN_CONSOLE_UNAVAILABLE,
  ErrorCode.ADMIN_REQUIRED,
  ErrorCode.AI_AUTHORIZATION_CONFLICT,
  ErrorCode.AI_CONSENT_REQUIRED,
  ErrorCode.AI_YEARS_REQUIRED,
  ErrorCode.ANNOUNCEMENT_INVALID,
  ErrorCode.BUSINESS_DAY_CHANGED,
  ErrorCode.POINTS_RULES_CHANGED,
  ErrorCode.POINTS_INSUFFICIENT,
  ErrorCode.POINTS_RESERVATION_EXPIRED,
  ErrorCode.VALIDATION_ERROR,
  ErrorCode.NOT_FOUND,
  ErrorCode.HTTP_ERROR,
  ErrorCode.AUTHENTICATION_FAILED,
  ErrorCode.NOT_READY,
  ErrorCode.CHALLENGE_INVALID,
  ErrorCode.REGISTRATION_UNAVAILABLE,
  ErrorCode.CURRENT_PASSWORD_INVALID,
  ErrorCode.PHONE_BINDING_REQUIRED,
  ErrorCode.PHONE_RESET_MISMATCH,
  ErrorCode.PHONE_BINDING_UNAVAILABLE,
  ErrorCode.IDEMPOTENCY_CONFLICT,
  ErrorCode.REQUEST_IN_PROGRESS,
  ErrorCode.RATE_LIMITED,
  ErrorCode.CATEGORY_NAME_CONFLICT,
  ErrorCode.CATEGORY_IN_USE,
  ErrorCode.CATEGORY_PRESET,
  ErrorCode.CATEGORY_UNAVAILABLE,
  ErrorCode.CATEGORY_FALLBACK_REQUIRED,
  ErrorCode.IDEMPOTENCY_RESULT_UNAVAILABLE,
  ErrorCode.GAME_COINS_INSUFFICIENT,
  ErrorCode.GAME_EXCHANGE_LIMIT,
  ErrorCode.GAME_MERGE_INVALID,
  ErrorCode.GAME_MAX_LEVEL,
  ErrorCode.GAME_BUILDING_INVALID,
  ErrorCode.GAME_CITIZEN_INVALID,
  ErrorCode.GAME_JOB_FULL,
  ErrorCode.INVALID_REQUEST,
  ErrorCode.INVALID_SCENE,
  ErrorCode.INVALID_AMOUNT,
  ErrorCode.INVALID_BUSINESS_DATE,
  ErrorCode.INVALID_DIRECTION,
  ErrorCode.INVALID_IDEMPOTENCY_KEY,
  ErrorCode.LEDGER_VERSION_CONFLICT,
  ErrorCode.BUDGET_VERSION_CONFLICT,
  ErrorCode.REMINDER_PREFERENCE_CONFLICT,
  ErrorCode.IMPORT_FILE_INVALID,
  ErrorCode.IMPORT_FORMAT_UNSUPPORTED,
  ErrorCode.IMPORT_UNSAFE,
  ErrorCode.IMPORT_RESOURCE_LIMIT,
  ErrorCode.IMPORT_VERSION_CONFLICT,
  ErrorCode.IMPORT_REVIEW_UNAVAILABLE,
  ErrorCode.IMPORT_ROW_NOT_ELIGIBLE,
  ErrorCode.IMPORT_DECISION_REQUIRED,
  ErrorCode.IMPORT_NOTHING_SELECTED,
  ErrorCode.IMPORT_SOURCE_CONFLICT,
  ErrorCode.MERCHANT_ALIAS_UNAVAILABLE,
  ErrorCode.REPORT_LIMIT_EXCEEDED,
  ErrorCode.EXPORT_LIMIT_EXCEEDED,
  // #104：计划支出的版本与状态冲突要原样透传，客户端据此重读列表。
  ErrorCode.PLANNED_EXPENSE_VERSION_CONFLICT,
  ErrorCode.PLANNED_EXPENSE_STATE_CONFLICT,
  // #103：订阅写入的两种冲突要原样透传，否则客户端只能看到 HTTP_ERROR，无法区分改期冲突与版本过期。
  ErrorCode.SUBSCRIPTION_VERSION_CONFLICT,
  ErrorCode.SUBSCRIPTION_RENEWAL_DATE_CONFLICT,
]);

/**
 * 5xx 对外的固定文案。
 *
 * 服务端异常自带的 message/details 可能含 SQL、凭据、内部路径，**一律不采信**，
 * 即使异常把它包成了结构化载荷（`{ code, message, details }`）。
 *
 * 503 分两种，靠异常类型而不是状态码区分：就绪探针失败是「已知且预期」的，
 * 其余 503 是别的依赖不可用，不能一并报成「数据库不可用」——那会把诊断方向带偏。
 */
const NOT_READY_BODY = {
  code: ErrorCode.NOT_READY,
  message: '数据库不可用，服务未就绪',
} as const;

const SERVICE_UNAVAILABLE_BODY = {
  code: ErrorCode.SERVICE_UNAVAILABLE,
  message: '服务暂时不可用',
} as const;

const FALLBACK_SERVER_ERROR = {
  code: ErrorCode.INTERNAL_ERROR,
  message: '服务器内部错误',
} as const;

/**
 * JSON 解析失败的特征。
 *
 * Node 的解析错误文本会带请求体片段，例如
 * `Unexpected token 'M', "{"a": MR9_SYN…" is not valid JSON`——直接回显等于把用户输入原样返回。
 */
const JSON_PARSE_FAILURE =
  /is not valid JSON|Unexpected end of JSON input|in JSON at position \d+|Expected .* in JSON/i;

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
 * 原则：
 * - 5xx 只回固定文案，堆栈与内部细节只进（脱敏后的）日志；
 * - 4xx 保留业务语义，但不回显请求内容；
 * - 探针的 503 是预期内的高频事件，只记一行；其余 5xx 必须留下堆栈与 cause 链。
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const requestId = getRequestId(http.getRequest());
    const response = http.getResponse<HttpResponseLike>();
    const { status, body } = toErrorResponse(exception);
    if (status === 401 && body.error.code === ErrorCode.AUTHENTICATION_FAILED) {
      response.setHeader?.('WWW-Authenticate', 'Bearer');
    }
    if (body.error.code === ErrorCode.RATE_LIMITED || body.error.code === ErrorCode.REQUEST_IN_PROGRESS) {
      const details = body.error.details as { retryAfterSeconds?: unknown } | undefined;
      const seconds = details?.retryAfterSeconds;
      if (typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0 && seconds <= 86400) {
        response.setHeader?.('Retry-After', String(seconds));
      }
    }

    if (status >= 500) {
      const reqPrefix = requestId ? `[req=${requestId}] ` : '';
      if (exception instanceof NotReadyException) {
        // 就绪探针会被高频调用，堆栈会把日志刷满，也会淹没真正的服务端故障。
        // 判定只看异常类型：状态码为 503 不足以证明这是探针（其他依赖也可能 503）。
        this.logger.warn(`${reqPrefix}${redactSensitive(`${status} ${body.error.code}：${body.error.message}`)}`);
      } else {
        // 展开 cause 链再脱敏：真实原因常在被包装的下一层，且往往才是带连接串的那层。
        this.logger.error(
          `${reqPrefix}服务端异常，已返回 ${status}`,
          redactSensitive(describeException(exception)),
        );
      }
    }

    response.status(status).json(body);
  }
}

export function toErrorResponse(exception: unknown): { status: number; body: ErrorResponseBody } {
  if (!(exception instanceof HttpException)) {
    return { status: 500, body: { error: { ...FALLBACK_SERVER_ERROR } } };
  }

  const status = exception.getStatus();

  // 5xx 先于一切判断：结构化载荷也不能绕过这条边界。
  if (status >= 500) {
    const payload = exception.getResponse();
    if (status === 503 && isStructuredPayload(payload) &&
      (payload.code === ErrorCode.LEDGER_TEMPORARILY_UNAVAILABLE || payload.code === ErrorCode.LEDGER_RESULT_UNKNOWN)) {
      const message = payload.code === ErrorCode.LEDGER_RESULT_UNKNOWN
        ? '记账结果未确认，请使用原身份、原幂等键和原载荷重试'
        : '记账暂时不可用，请稍后使用原幂等键重试';
      return { status, body: { error: { code: payload.code, message } } };
    }
    if (status === 503 && isStructuredPayload(payload) && payload.code === ErrorCode.GAME_EXCHANGE_UNAVAILABLE) {
      return { status, body: { error: { code: ErrorCode.GAME_EXCHANGE_UNAVAILABLE, message: '积分兑换暂不可用' } } };
    }
    if (status === 503 && isStructuredPayload(payload) && payload.code === ErrorCode.GAME_UNAVAILABLE) {
      return { status, body: { error: { code: ErrorCode.GAME_UNAVAILABLE, message: '青禾校园暂未开放' } } };
    }
    if (exception instanceof NotReadyException) {
      return { status, body: { error: { ...NOT_READY_BODY } } };
    }
    // 其余 503 是别的依赖不可用，归因不能写成「数据库未就绪」
    const known = status === 503 ? SERVICE_UNAVAILABLE_BODY : FALLBACK_SERVER_ERROR;
    return { status, body: { error: { ...known } } };
  }

  // 解析失败与业务错误都是 400，但绝不能把请求片段回显出去。
  if (status === 400 && isJsonParseFailure(exception)) {
    return {
      status,
      body: { error: { code: ErrorCode.VALIDATION_ERROR, message: '请求体不是合法的 JSON' } },
    };
  }

  const payload = exception.getResponse();
  if (isStructuredPayload(payload) && CLIENT_ERROR_CODES.has(payload.code)) {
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

  if (status === 404) {
    // 与 400 不同，这里刻意用固定文案：回显「哪个资源不存在」会变成
    // 资源枚举的探测手段。需要区分时由业务在 details 里给可公开的提示。
    return { status, body: { error: { code: ErrorCode.NOT_FOUND, message: '请求的资源不存在' } } };
  }

  // 业务主动抛出的 4xx 保留原文案——改写成固定文案会让调用方和日志同时失去真实原因。
  return { status, body: { error: { code: ErrorCode.HTTP_ERROR, message } } };
}

function isJsonParseFailure(exception: HttpException): boolean {
  const payload = exception.getResponse();
  const payloadMessage =
    typeof payload === 'object' && payload !== null && 'message' in payload
      ? String((payload as { message: unknown }).message)
      : '';

  return JSON_PARSE_FAILURE.test(exception.message) || JSON_PARSE_FAILURE.test(payloadMessage);
}
