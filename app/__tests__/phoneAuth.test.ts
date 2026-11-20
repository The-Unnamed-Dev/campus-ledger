import { ApiClient } from '../src/api/client';
import {
  normalizeMainlandPhone,
  phoneAuth,
  submitProtectedPhoneOperation,
} from '../src/auth/phoneAuth';
import { SessionManager } from '../src/auth/session';
import { Vault } from '../src/auth/vault';

const key = 'a'.repeat(48);
const token = 'b'.repeat(43);

function response(data: unknown, status = 200) {
  return {
    ok: status < 400,
    status,
    json: async () => ({ data }),
    text: async () =>
      JSON.stringify({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'safe' },
      }),
  };
}

test.each([
  ['13800000000', '+8613800000000'],
  [' +8613800000000 ', '+8613800000000'],
  ['+14155552671', undefined],
  ['12800000000', undefined],
])('accepts only mainland phone formats %s', (input, normalized) => {
  expect(normalizeMainlandPhone(input)).toBe(normalized);
});

test('submits the original public reset request with a string code and idempotency key', async () => {
  const request = jest.fn(async (_url: string, _init: RequestInit) =>
    response({ reset: true }),
  );
  const client = new ApiClient({
    fetchImpl: request as unknown as typeof fetch,
  });

  await expect(
    phoneAuth.confirm(
      client,
      'password-reset',
      {
        account: 'person',
        phone: '+8613800000000',
        challengeId: 'challenge',
        code: '001234',
        newPassword: 'new-password',
      },
      key,
    ),
  ).resolves.toEqual({ reset: true });

  const [[url, init]] = request.mock.calls;
  expect(url).toMatch(/\/auth\/phone\/password-reset\/confirm$/);
  expect((init.headers as Headers).get('Idempotency-Key')).toBe(key);
  expect((init.headers as Headers).get('Authorization')).toBeNull();
  expect(JSON.parse(init.body as string)).toEqual({
    account: 'person',
    phone: '+8613800000000',
    challengeId: 'challenge',
    code: '001234',
    newPassword: 'new-password',
  });
});

test('a lost rebind response retains only the receipt identity and blocks the old session', async () => {
  let vault: Vault = {
    active: { token, expiresAt: '2099-02-01T00:00:00Z' },
    changes: [],
    revocations: [],
  };
  const request = jest.fn(async (url: string) => {
    if (url.endsWith('/auth/me')) {
      return response({ userId: 'person' });
    }
    throw new Error('connection closed');
  });
  const manager = new SessionManager(
    'http://localhost:8080',
    {
      read: async () => vault,
      write: async value => {
        vault = value;
      },
    },
    request as unknown as typeof fetch,
  );
  await manager.restore();
  await expect(
    submitProtectedPhoneOperation(
      manager,
      'rebind',
      {
        oldPassword: 'secret-password',
        newPhone: '+8613800000000',
        oldChallengeId: 'old-challenge',
        newChallengeId: 'new-challenge',
        newCode: '001234',
      },
      key,
    ),
  ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  expect(manager.snapshot().status).toBe('blocked');
  expect(vault.phoneReceipts).toEqual([
    { userId: 'person', purpose: 'rebind', key },
  ]);
  expect(JSON.stringify(vault)).not.toMatch(
    /secret-password|13800000000|001234/,
  );
  expect(
    request.mock.calls.filter(([url]) => url.endsWith('/rebind/confirm')),
  ).toHaveLength(1);
});

test('an invalid success envelope cannot be shown as a completed write', async () => {
  const request = jest.fn(async () => response({ bound: true }));
  const client = new ApiClient({
    fetchImpl: request as unknown as typeof fetch,
  });
  await expect(
    phoneAuth.confirm(
      client,
      'registration',
      {
        account: 'person',
        phone: '+8613800000000',
        password: 'new-password',
        challengeId: 'challenge',
        code: '001234',
      },
      key,
    ),
  ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});
