// #33：项目自编的完整弱口令清单，无第三方数据集或在线检查依赖。
// 仅完整匹配；不把口令中的常用词子串或字符组成作为拒绝条件。
const COMMON_PASSWORDS = new Set([
  '123456', '1234567', '12345678', '123456789', '1234567890', '123456789012345',
  '654321', '111111', '000000', '112233', '123123', '121212', '666666', '888888',
  'abcdef', 'abcdefg', 'abc123', 'abc123456', 'qwerty', 'qwertyuiop', 'qwerty123',
  'password', 'password1', 'password123', 'passwordpassword', 'admin123', 'administrator',
  'letmein', 'welcome', 'welcome123', 'iloveyou', 'monkey', 'dragon', 'football',
  'sunshine', 'princess', 'trustno1', 'changeme', 'secret', 'test123', 'passw0rd',
  'campusledger', 'campus-ledger', '青禾记账',
]);

export type PasswordProblem = 'passwordFormat' | 'passwordWeak';

export function validPasswordFormat(value: unknown): boolean {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cs}]/u.test(value)) return false;
  const count = Array.from(value).length;
  return count >= 6 && count <= 128;
}

export function weakPassword(value: string, account?: string): boolean {
  const folded = value.toLowerCase();
  return COMMON_PASSWORDS.has(folded) ||
    (account !== undefined && (folded === account || folded === `${account}123`));
}

export function passwordProblem(value: unknown, account?: string): PasswordProblem | undefined {
  if (!validPasswordFormat(value)) return 'passwordFormat';
  return weakPassword(value as string, account) ? 'passwordWeak' : undefined;
}

export function validPassword(value: unknown, account?: string): boolean {
  return passwordProblem(value, account) === undefined;
}
