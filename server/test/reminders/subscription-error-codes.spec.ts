import { ConflictException, type ArgumentsHost } from '@nestjs/common';
import { ErrorCode } from '../../src/common/errors/error-codes.js';
import { AllExceptionsFilter } from '../../src/common/http/all-exceptions.filter.js';

function run(exception: unknown) {
  const bodies: Array<{ error: { code: string; message: string } }> = [];
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({
        status: () => ({ json: (body: { error: { code: string; message: string } }) => bodies.push(body) }),
        setHeader: () => undefined,
      }),
      getRequest: () => ({ url: '/subscriptions/x', method: 'PATCH' }),
    }),
  } as unknown as ArgumentsHost;
  new AllExceptionsFilter().catch(exception, host);
  return bodies[0]!;
}

describe('订阅写入的冲突码对外透传', () => {
  test('版本冲突不被兜底成 HTTP_ERROR', () => {
    const body = run(new ConflictException({
      code: ErrorCode.SUBSCRIPTION_VERSION_CONFLICT, message: '订阅已在其他地方更新，请重新读取',
    }));
    expect(body.error.code).toBe('SUBSCRIPTION_VERSION_CONFLICT');
  });

  test('续费日冲突不被兜底成 HTTP_ERROR', () => {
    const body = run(new ConflictException({
      code: ErrorCode.SUBSCRIPTION_RENEWAL_DATE_CONFLICT, message: '续费日必须晚于最近一次已确认的续费日',
    }));
    expect(body.error.code).toBe('SUBSCRIPTION_RENEWAL_DATE_CONFLICT');
  });

  test('未登记的码仍按 HTTP_ERROR 兜底', () => {
    const body = run(new ConflictException({ code: 'SOMETHING_ELSE', message: '未知冲突' }));
    expect(body.error.code).toBe('HTTP_ERROR');
  });
});
