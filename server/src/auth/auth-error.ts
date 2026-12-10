import { HttpException } from '@nestjs/common';

export const AUTH_PROBLEMS = {
  ADMIN_USER_INVALID: [400, '请检查用户管理参数'],
  ADMIN_USER_CONFLICT: [409, '用户状态或资料已变更，请刷新后重试'],
  ADMIN_REQUIRED: [403, '需要管理员权限'],
  ANNOUNCEMENT_INVALID: [400, '请检查公告内容、目标账号或分页参数'],
  VALIDATION_ERROR: [400, '请求参数校验失败'],
  NOT_FOUND: [404, '请求的资源不存在'],
  AUTHENTICATION_FAILED: [401, '身份验证失败'],
  CHALLENGE_INVALID: [400, '验证信息无效或已失效，请重新获取'],
  IDEMPOTENCY_CONFLICT: [409, '请求标识与原操作不一致'],
  REQUEST_IN_PROGRESS: [409, '原请求尚未确认，请使用原请求重试'],
  REGISTRATION_UNAVAILABLE: [409, '无法完成注册，请检查信息或尝试登录'],
  CURRENT_PASSWORD_INVALID: [409, '当前密码不正确'],
  PHONE_BINDING_REQUIRED: [409, '请先验证并绑定手机号'],
  PHONE_BINDING_UNAVAILABLE: [409, '无法绑定此手机号，请检查后重试'],
  PHONE_RESET_MISMATCH: [400, '账号或手机号输入有误，请核对后重试'],
  RATE_LIMITED: [429, '请求过于频繁，请稍后重试'],
  SERVICE_UNAVAILABLE: [503, '服务暂时不可用'],
} as const;

export type AuthProblemCode = keyof typeof AUTH_PROBLEMS;
export type ValidationField = 'password' | 'newPassword';
export type PasswordConstraint = 'passwordFormat' | 'passwordWeak';
export interface ValidationDetail { field: ValidationField; constraint: PasswordConstraint }

export class AuthProblem extends HttpException {
  constructor(
    readonly code: AuthProblemCode,
    readonly retryAfterSeconds?: number,
    validationField: ValidationField = 'password',
    validationConstraint: PasswordConstraint = 'passwordFormat',
  ) {
    const [status, message] = AUTH_PROBLEMS[code];
    super({ code, message, ...(code === 'VALIDATION_ERROR' ? { details: [{ path: validationField, constraints: [validationConstraint] }] } : {}), ...(retryAfterSeconds === undefined ? {} : {
      details: { retryAfterSeconds },
    }) }, status);
  }
}

export const unavailable = (): AuthProblem => new AuthProblem('SERVICE_UNAVAILABLE');
export const AUTH_CLOCK = Symbol('AUTH_CLOCK');
export type AuthClock = () => Date;
