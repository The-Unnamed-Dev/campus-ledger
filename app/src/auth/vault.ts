export interface Credential {
  token: string;
  expiresAt: string;
  passwordWrite?: { kind: 'change' | 'reset'; key: string };
}
export interface Receipt {
  account: string;
  key: string;
}
export type PhoneReceiptPurpose = 'password-change' | 'binding' | 'rebind';
export interface PhoneOperationReceipt {
  userId: string;
  purpose: PhoneReceiptPurpose;
  key: string;
}
export interface Vault {
  active?: Credential;
  revocations: Credential[];
  changes: Receipt[];
  phoneReceipts?: PhoneOperationReceipt[];
  checkInReceipts?: CheckInReceipt[];
  archivedCheckInReceipts?: CheckInReceipt[];
  campusExchangeReceipts?: CampusExchangeReceipt[];
}
export interface CampusExchangeReceipt {
  userId: string;
  points: number;
  key: string;
}
export interface CheckInReceipt {
  userId: string;
  businessDay: string;
  rulesVersion: string;
  key: string;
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

function checkInReceipt(item: CheckInReceipt) {
  return !!item && typeof item.userId === 'string' && /^[a-f0-9]{32}$/.test(item.userId) &&
    typeof item.businessDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.businessDay) &&
    item.rulesVersion === 'points-v1' && typeof item.key === 'string' && /^[A-Za-z0-9_-]{22,128}$/.test(item.key);
}

export function parseVault(text: string): Vault {
  const value: unknown = JSON.parse(text);
  const data = value as Vault;
  if (
    !data ||
    !Array.isArray(data.revocations) ||
    !data.revocations.every(credential) ||
    (data.archivedCheckInReceipts !== undefined && (!Array.isArray(data.archivedCheckInReceipts) ||
      !data.archivedCheckInReceipts.every(checkInReceipt))) ||
    (data.checkInReceipts !== undefined &&
      (!Array.isArray(data.checkInReceipts) || !data.checkInReceipts.every(item =>
        !!item && typeof item.userId === 'string' && /^[a-f0-9]{32}$/.test(item.userId) &&
        typeof item.businessDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.businessDay) &&
        typeof item.rulesVersion === 'string' && item.rulesVersion === 'points-v1' &&
        typeof item.key === 'string' && /^[A-Za-z0-9_-]{22,128}$/.test(item.key)) ||
        new Set(data.checkInReceipts.map(item => item.userId)).size !== data.checkInReceipts.length)) ||
    (data.active !== undefined && !credential(data.active)) ||
    (data.campusExchangeReceipts !== undefined && (
      !Array.isArray(data.campusExchangeReceipts) ||
      !data.campusExchangeReceipts.every(item => !!item && typeof item.userId === 'string' &&
        /^[a-f0-9]{32}$/.test(item.userId) && Number.isSafeInteger(item.points) && item.points > 0 &&
        typeof item.key === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(item.key)) ||
      new Set(data.campusExchangeReceipts.map(item => item.userId)).size !== data.campusExchangeReceipts.length
    )) ||
    (data.phoneReceipts !== undefined &&
      (!Array.isArray(data.phoneReceipts) ||
        !data.phoneReceipts.every(item =>
          !!item &&
          typeof item.userId === 'string' &&
          ['password-change', 'binding', 'rebind'].includes(item.purpose) &&
          typeof item.key === 'string' &&
          /^[A-Za-z0-9_-]{22,128}$/.test(item.key),
        ))) ||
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
