import { BadRequestException } from '@nestjs/common';
import type { ValidationError } from 'class-validator';
import { ErrorCode } from '../errors/error-codes.js';

export interface FieldViolation {
  /** 出问题的字段路径，例如 profile.address.city */
  readonly path: string;
  /** 违反的约束名，例如 isNotEmpty —— 只给约束名，不回显用户输入的值 */
  readonly constraints: readonly string[];
}

/**
 * 把 class-validator 的错误树压平成可公开的字段级信息。
 *
 * 不包含 target（整个 DTO 实例）与 value（用户原始输入）：
 * 前者会泄露服务端对象结构，后者会把用户输入回显进响应体和日志。
 */
export function toFieldViolations(errors: readonly ValidationError[], parent = ''): FieldViolation[] {
  return errors.flatMap((error) => {
    const path = parent === '' ? error.property : `${parent}.${error.property}`;
    const own: FieldViolation[] =
      error.constraints === undefined
        ? []
        : [{ path, constraints: Object.keys(error.constraints) }];
    const nested = toFieldViolations(error.children ?? [], path);
    return [...own, ...nested];
  });
}

/**
 * ValidationPipe 的异常工厂：把校验失败统一成 VALIDATION_ERROR 结构，
 * 让全局异常过滤器可以直接透传，不必再猜 message 数组的格式。
 */
export function validationExceptionFactory(errors: ValidationError[]): BadRequestException {
  const violations = toFieldViolations(errors);
  const constraints = new Set(violations.flatMap((item) => item.constraints));
  const ledgerDto = errors.some((error) => (error.target as { constructor?: { name?: string } } | undefined)?.constructor?.name === 'CreateEntryDto');
  const code = ledgerDto && constraints.has('whitelistValidation') ? ErrorCode.INVALID_REQUEST
    : ledgerDto && constraints.has('entryAmount') ? ErrorCode.INVALID_AMOUNT
      : ledgerDto && constraints.has('businessDate') ? ErrorCode.INVALID_BUSINESS_DATE
        : ledgerDto && constraints.has('ledgerDirection') ? ErrorCode.INVALID_DIRECTION : ErrorCode.VALIDATION_ERROR;
  return new BadRequestException({
    code,
    message: '请求参数校验失败',
    details: violations,
  });
}
