export interface Credential {
  token: string;
  expiresAt: string;
  passwordWrite?: { kind: 'change' | 'reset'; key: string };
}
export interface Receipt {
  account: string;
  key: string;
}
export interface Vault {
  active?: Credential;
  revocations: Credential[];
  changes: Receipt[];
}
export interface SecureStore {
  read(): Promise<Vault>;
  write(value: Vault): Promise<void>;
  reset?(): Promise<void>;
}
export const emptyVault = (): Vault => ({ revocations: [], changes: [] });

function credential(value: unknown): value is Credential {
  const item = value as Credential | undefined;
  return (
    !!item &&
    /^[A-Za-z0-9_-]{43}$/.test(item.token) &&
    typeof item.expiresAt === 'string' &&
    Number.isFinite(Date.parse(item.expiresAt)) &&
    (item.passwordWrite === undefined ||
      (!!item.passwordWrite &&
        ['change', 'reset'].includes(item.passwordWrite.kind) &&
        typeof item.passwordWrite.key === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(item.passwordWrite.key)))
  );
}

export function parseVault(text: string): Vault {
  const value: unknown = JSON.parse(text);
  const data = value as Vault;
  if (
    !data ||
    !Array.isArray(data.revocations) ||
    !data.revocations.every(credential) ||
    (data.active !== undefined && !credential(data.active)) ||
    !Array.isArray(data.changes) ||
    !data.changes.every(
      item =>
        typeof item.account === 'string' &&
        /^[A-Za-z0-9_-]{22,128}$/.test(item.key),
    )
  ) {
    throw new Error('安全会话数据不可用，请清除本机凭据后重新登录');
  }
  return data;
}
