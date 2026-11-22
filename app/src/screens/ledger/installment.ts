import * as Keychain from 'react-native-keychain';
import { ApiError } from '../../api/client';
import { classifyFailure, PENDING_DEFAULT } from './addEntry';
import type { InstallmentBody, InstallmentResult } from './ledgerApi';
import { validateAmount } from './ledgerFormat';

export function installmentsEnabled(): boolean {
  return process.env.LEDGER_INSTALLMENTS === 'enabled';
}

function minor(amount: string): bigint {
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

export function validateInstallmentAmount(amount: string, periods: string) {
  const checked = validateAmount(amount);
  if (!checked.amount) return { error: checked.error ?? '请输入总金额' };
  if (!/^[0-9]{1,2}$/.test(periods) || Number(periods) < 2 || Number(periods) > 36) {
    return { error: '期数须为 2～36 的整数' };
  }
  const periodCount = Number(periods);
  if (minor(checked.amount) < BigInt(periodCount)) return { error: '每期金额至少为 0.01 元' };
  return { amount: checked.amount, periodCount };
}

export function installmentFailure(error: unknown, retry: boolean) {
  if (error instanceof ApiError) {
    if (error.code === 'IDEMPOTENCY_RESULT_UNAVAILABLE') {
      return { kind: 'conflict' as const, message: '原分期已入账，首次明细已无法恢复。请到账单核对，避免重复记账。' };
    }
    if (error.status === 404) return { kind: 'pending' as const, message: PENDING_DEFAULT };
  }
  return classifyFailure(error, retry);
}

export interface PendingInstallment {
  key: string;
  body: InstallmentBody;
}

export function installmentStorage(baseUrl: string, userId: string) {
  const service = `campus-ledger:installment:${encodeURIComponent(baseUrl)}:${encodeURIComponent(userId)}`;
  const read = async (): Promise<PendingInstallment | undefined> => {
    const value = await Keychain.getGenericPassword({ service });
    if (!value) return;
    const record: PendingInstallment = JSON.parse(value.password);
    const body = record?.body;
    if (value.username !== userId || typeof record?.key !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(record.key) ||
      !body || typeof body.totalAmount !== 'string' || typeof body.periodCount !== 'number' ||
      !validateInstallmentAmount(body.totalAmount, String(body.periodCount)).amount ||
      typeof body.firstOccurredOn !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(body.firstOccurredOn) ||
      (body.categoryId !== null && (typeof body.categoryId !== 'string' || !/^[a-f0-9]{32}$/.test(body.categoryId))) ||
      (body.note !== null && typeof body.note !== 'string')) {
      throw new Error('无法读取原分期请求');
    }
    return record;
  };
  return {
    service,
    read,
    async save(record: PendingInstallment) {
      if (!await Keychain.setGenericPassword(userId, JSON.stringify(record), {
        service,
        storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
        securityLevel: Keychain.SECURITY_LEVEL.SECURE_SOFTWARE,
        accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      })) throw new Error('无法安全保存原分期请求');
    },
    async clear(key: string) {
      if ((await read())?.key === key && !await Keychain.resetGenericPassword({ service })) {
        throw new Error('无法清理本机分期请求');
      }
    },
  };
}

export function validateInstallmentResult(result: InstallmentResult, body: InstallmentBody): InstallmentResult {
  const invalid = new ApiError('INVALID_RESPONSE', '分期确认结果格式有误');
  if (!result || typeof result.batchId !== 'string' || !/^[a-f0-9]{32}$/.test(result.batchId) ||
    typeof result.totalAmount !== 'string' || !/^[0-9]+\.[0-9]{2}$/.test(result.totalAmount) ||
    result.periodCount !== body.periodCount || !Array.isArray(result.entries) || result.entries.length !== body.periodCount) {
    throw invalid;
  }
  const ids = new Set<string>();
  let sum = 0n;
  for (const [index, entry] of result.entries.entries()) {
    if (!entry || typeof entry.id !== 'string' || ids.has(entry.id) ||
      typeof entry.amount !== 'string' || !/^[0-9]+\.[0-9]{2}$/.test(entry.amount) ||
      typeof entry.occurredOn !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(entry.occurredOn) ||
      entry.direction !== 'expense' || entry.installment?.batchId !== result.batchId ||
      entry.installment.periodCount !== result.periodCount || entry.installment.periodIndex !== index + 1) {
      throw invalid;
    }
    ids.add(entry.id);
    sum += minor(entry.amount);
  }
  if (result.entries[0]?.occurredOn !== body.firstOccurredOn ||
    sum !== minor(result.totalAmount) || sum !== minor(body.totalAmount)) throw invalid;
  return result;
}
