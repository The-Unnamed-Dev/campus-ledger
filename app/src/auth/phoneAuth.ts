import { ApiClient, ApiError, RequestOptions } from '../api/client';
import { SessionManager } from './session';
import type { PhoneReceiptPurpose } from './vault';

export type PhoneBinding =
  | { state: 'bound'; maskedPhone: string }
  | { state: 'unbound'; maskedPhone: null };

export interface PhoneChallenge {
  challengeId: string;
  expiresAt: string;
  retryAfterSeconds: number;
}

type AccountPhone = { account: string; phone: string };
type PasswordProof = { oldPassword: string };
type CodeProof = { challengeId: string; code: string };
type Rebind = PasswordProof & { newPhone: string };

interface ChallengeInputs {
  registration: AccountPhone & { password: string };
  'password-reset': AccountPhone;
  'password-change': PasswordProof;
  binding: PasswordProof & { phone: string };
  'rebind/old': Rebind;
  'rebind/new': Rebind & { oldChallengeId: string; oldCode: string };
}

interface ConfirmationInputs {
  registration: ChallengeInputs['registration'] & CodeProof;
  'password-reset': AccountPhone & CodeProof & { newPassword: string };
  'password-change': PasswordProof & CodeProof & { newPassword: string };
  binding: ChallengeInputs['binding'] & CodeProof;
  rebind: Rebind & {
    oldChallengeId: string;
    newChallengeId: string;
    newCode: string;
  };
}

const outcome = {
  registration: 'registered',
  'password-reset': 'reset',
  'password-change': 'changed',
  binding: 'bound',
  rebind: 'rebound',
} as const;

const phoneRoot = '/auth/phone';
export const PHONE_RESEND_SECONDS = 60;

export function retryLabel(seconds: number) {
  return seconds <= 60 ? seconds + 's' : Math.ceil(seconds / 60) + '分';
}

export function retryAria(seconds: number) {
  return seconds <= 60
    ? seconds + ' 秒后可重发'
    : Math.ceil(seconds / 60) + ' 分钟后可重发';
}

export function phoneAuthEnabled(injected = process.env.AUTH_PHONE_SMS) {
  return injected === 'enabled';
}

export function normalizeMainlandPhone(input: string) {
  const match = /^(?:\+86)?(1[3-9][0-9]{9})$/.exec(input.trim());
  return match ? '+86' + match[1] : undefined;
}

function requireFact(data: unknown, fact: string) {
  if (
    !data ||
    typeof data !== 'object' ||
    !(fact in data) ||
    (data as Record<string, unknown>)[fact] !== true
  ) {
    throw new ApiError('INVALID_RESPONSE', '服务端响应无法确认操作结果');
  }
}

export const phoneAuth = {
  async challenge<K extends keyof ChallengeInputs>(
    client: ApiClient,
    purpose: K,
    body: ChallengeInputs[K],
    key: string,
    signal?: AbortSignal,
  ) {
    const path = purpose.startsWith('rebind/')
      ? '/rebind/' + purpose.split('/')[1] + '-challenges'
      : '/' + purpose + '/challenges';
    const data = await client.post<PhoneChallenge>(phoneRoot + path, body, {
      headers: {
        'Idempotency-Key': key,
        ...(purpose === 'password-reset' ? { 'X-Phone-Reset-Feedback': 'binding-v1' } : {}),
      },
      signal,
    });
    if (
      !data ||
      typeof data.challengeId !== 'string' ||
      !data.challengeId ||
      typeof data.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(data.expiresAt)) ||
      !Number.isSafeInteger(data.retryAfterSeconds) ||
      data.retryAfterSeconds < 0
    ) {
      throw new ApiError('INVALID_RESPONSE', '服务端响应无法确认验证码申请');
    }
    return data;
  },

  async confirm<K extends keyof ConfirmationInputs>(
    client: ApiClient,
    purpose: K,
    body: ConfirmationInputs[K],
    key: string,
    signal?: AbortSignal,
  ) {
    const data = await client.post<Record<string, unknown>>(
      phoneRoot + '/' + purpose + '/confirm',
      body,
      {
        headers: { 'Idempotency-Key': key },
        signal,
      },
    );
    requireFact(data, outcome[purpose]);
    return data;
  },

  async receipt(
    client: ApiClient,
    purpose: PhoneReceiptPurpose,
    key: string,
    options: RequestOptions,
  ) {
    const data = await client.get(
      phoneRoot + '/operation-receipts/' + encodeURIComponent(key),
      options,
    );
    requireFact(data, outcome[purpose]);
  },
};

export function definitelyRejected(error: unknown) {
  return (
    error instanceof ApiError &&
    (error.status === 400 ||
      error.status === 429 ||
      [
        'REGISTRATION_UNAVAILABLE',
        'PHONE_BINDING_REQUIRED',
        'PHONE_BINDING_UNAVAILABLE',
        'CURRENT_PASSWORD_INVALID',
        'IDEMPOTENCY_CONFLICT',
      ].includes(error.code))
  );
}

export async function submitProtectedPhoneOperation<
  K extends PhoneReceiptPurpose,
>(
  manager: SessionManager,
  purpose: K,
  body: ConfirmationInputs[K],
  key: string,
  active = () => true,
) {
  const scope = manager.scope();
  const userId = manager.snapshot().userId;
  if (!userId) {
    throw new Error('请重新登录后操作');
  }
  await manager.rememberPhoneReceipt({ userId, key, purpose }, scope.current);
  let operation: ReturnType<SessionManager['beginPasswordWrite']> | undefined;
  try {
    if (!scope.current() || !active()) {
      await manager.clearPhoneReceipt(userId, key);
      return false;
    }
    if (purpose !== 'binding') {
      operation = manager.beginPasswordWrite('change', key);
      await operation.ready;
      if (!active()) {
        await operation.finish('rejected');
        await manager.clearPhoneReceipt(userId, key);
        return false;
      }
    }
    await phoneAuth.confirm(
      operation?.client ?? scope.client,
      purpose,
      body,
      key,
      operation?.signal ?? scope.signal,
    );
  } catch (error) {
    if (definitelyRejected(error)) {
      await operation?.finish('rejected');
      await manager.clearPhoneReceipt(userId, key);
    } else {
      await operation?.finish('unknown');
    }
    throw error;
  }

  try {
    await manager.clearPhoneReceipt(userId, key);
  } finally {
    await operation?.finish(
      'success',
      purpose === 'rebind' ? '手机号已更换，请重新登录' : undefined,
    );
  }
  return purpose === 'binding' && active() && scope.current();
}
