export function requestId(): string {
  const runtime = globalThis as typeof globalThis & {
    RN$Bridgeless?: boolean;
    nativeCallSyncHook?: unknown;
  };
  // 该库在旧式远程调试器中会降级到 Math.random，提交路径拒绝此模式。
  if (
    __DEV__ &&
    runtime.RN$Bridgeless !== true &&
    runtime.nativeCallSyncHook === undefined
  ) {
    throw new Error('请在 Android 原生运行环境中提交此操作');
  }
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

// 仅保留当前表单内存中的原请求。修改字段即生成新操作，重试原操作复用标识。
export class FormOperation {
  private signature = '';
  private key = '';
  constructor(private readonly generate = requestId) {}
  for(body: unknown): string {
    const signature = JSON.stringify(body);
    if (signature !== this.signature || !this.key) {
      const generated = this.generate();
      this.signature = signature;
      this.key = generated;
    }
    return this.key;
  }
  clear() {
    this.signature = '';
    this.key = '';
  }
}

export function accountValue(value: string): string {
  return value.trim().replace(/[A-Z]/g, letter => letter.toLowerCase());
}
export function accountError(value: string): string | undefined {
  return /^[a-z][a-z0-9_]{3,31}$/.test(accountValue(value))
    ? undefined
    : '账号须为 4～32 位，以英文字母开头，可含数字和下划线';
}
export const PASSWORD_HINT = '6-128字符';

export function passwordError(value: string): string | undefined {
  return Array.from(value).length >= 6 &&
    Array.from(value).length <= 128 &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
    ? undefined
    : '密码须为 6～128 个字符';
}
export function contactError(kind: string, value: string): string | undefined {
  const valid =
    kind === 'phone'
      ? /^(?:1\d{10}|\+[1-9]\d{7,14})$/.test(value.trim())
      : /^[\x21-\x7e]+@[\x21-\x7e]+\.[\x21-\x7e]+$/.test(value.trim()) &&
        value.trim().length <= 254;
  return valid
    ? undefined
    : kind === 'phone'
    ? '请输入有效手机号，国际号码须带国家代码'
    : '请输入有效邮箱';
}
