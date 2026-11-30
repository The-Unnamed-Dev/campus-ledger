import { AiDecision, fields } from './ai-input.js';

export type CredentialAction = 'verify' | 'add' | 'replace' | 'disable' | 'enable';
export interface CredentialChange {
  action: CredentialAction;
  revision: number;
  slot?: number;
  key?: string;
}

export const invalidCredentialRequest = () => new AiDecision({ code: 'VALIDATION_ERROR', message: '密钥管理请求参数无效' }, 400);

export function parseCredentialChange(value: unknown): CredentialChange {
  if (value === null || typeof value !== 'object' || !('action' in value)) throw invalidCredentialRequest();
  const action = value.action;
  if (action !== 'verify' && action !== 'add' && action !== 'replace' && action !== 'disable' && action !== 'enable') {
    throw invalidCredentialRequest();
  }
  const withKey = action === 'verify' || action === 'add' || action === 'replace';
  const withSlot = action === 'replace' || action === 'disable' || action === 'enable';
  const row = fields(value, ['action', 'revision', ...(withKey ? ['key'] : []), ...(withSlot ? ['slot'] : [])], invalidCredentialRequest);
  if (!Number.isSafeInteger(row.revision) || (row.revision as number) < 0 || (row.revision as number) > 0xfffffffe) {
    throw invalidCredentialRequest();
  }
  if (withSlot && (!Number.isInteger(row.slot) || (row.slot as number) < 1 || (row.slot as number) > 255)) throw invalidCredentialRequest();
  if (withKey && (typeof row.key !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(row.key))) throw invalidCredentialRequest();
  return { action, revision: row.revision as number, ...(withSlot && { slot: row.slot as number }), ...(withKey && { key: row.key as string }) };
}

export function credentialOperationKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{22,128}$/.test(value)) throw invalidCredentialRequest();
  return value;
}
