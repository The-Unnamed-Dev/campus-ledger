import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client';

export function fieldConstraints(details: unknown): string[] {
  if (!Array.isArray(details)) {
    return [];
  }
  return details.flatMap(item => {
    if (!item || typeof item !== 'object') {
      return [];
    }
    const value = (item as { constraints?: unknown }).constraints;
    return Array.isArray(value)
      ? value.filter((name): name is string => typeof name === 'string')
      : [];
  });
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'HTTP_ERROR' && error.status === 409) { return '资料版本已改变，请重新读取后编辑'; }
    if (error.status === 503) { return '服务暂时不可用，请稍后重试'; }
    if (error.code === 'VALIDATION_ERROR') {
      const constraints = fieldConstraints(error.details);
      if (constraints.includes('passwordWeak')) {
        return '密码过于简单，请重新设置！';
      }
      if (
        constraints.includes('passwordFormat') ||
        constraints.includes('passwordPolicy')
      ) {
        return '密码须为 6～128 个字符';
      }
    }
    const messages: Record<string, string> = {
      AUTHENTICATION_FAILED: '账号或密码不正确',
      RATE_LIMITED: '操作过于频繁，请稍后再试',
      SERVICE_UNAVAILABLE: '服务暂时不可用，请稍后重试',
      PHONE_BINDING_REQUIRED: '请先绑定手机号，再操作',
      PHONE_BINDING_UNAVAILABLE: '无法绑定该手机号，请检查填写的信息',
      PHONE_RESET_MISMATCH: '账号或手机号输入有误，请核对后重试',
      REGISTRATION_UNAVAILABLE: '无法完成注册，请检查信息或尝试登录',
      VALIDATION_ERROR: '填写的信息未通过校验，请检查后重试',
      CHALLENGE_INVALID: '验证码或重置链接无效或已过期，请重新获取',
      VERSION_CONFLICT: '资料已发生变化，请重新读取后编辑',
      IDEMPOTENCY_CONFLICT: '操作内容发生变化，请确认后重新操作',
      REQUEST_IN_PROGRESS: '原操作仍在处理中，请稍后确认',
      NETWORK_ERROR: '网络中断，操作结果尚未确认，请重试原操作',
      TIMEOUT: '等待超时，操作结果尚未确认，请重试原操作',
      NOT_FOUND: '暂时无法确认原操作结果，请通过登录或找回恢复账户使用',
    };
    return messages[error.code] ?? '操作未完成，请检查信息或稍后重试';
  }
  return error instanceof Error ? error.message : '操作未完成，请稍后重试';
}
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(async (
    action: () => Promise<string | void>,
    { retainFeedback = false }: { retainFeedback?: boolean } = {},
  ) => {
    if (locked.current) {
      return;
    }
    locked.current = true;
    setBusy(true);
    if (!retainFeedback) {
      setMessage('');
      setFailed(false);
    }
    try {
      const text = await action();
      if (mounted.current) {
        if (text || retainFeedback) setMessage(text || '');
        if (retainFeedback) setFailed(false);
      }
    } catch (error) {
      if (mounted.current) {
        setMessage(errorMessage(error));
        setFailed(true);
      }
    } finally {
      locked.current = false;
      if (mounted.current) {
        setBusy(false);
      }
    }
  }, []);
  return { busy, message, failed, run, setMessage, setFailed };
}
