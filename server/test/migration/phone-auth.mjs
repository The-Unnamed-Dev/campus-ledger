import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const key = () => randomBytes(24).toString('base64url');
const id = () => randomBytes(16).toString('hex');
const oldPassword = 'EmailUser$Password10';
const newPassword = 'NewPassword$100';
const thirdPassword = 'ResetPassword$200';

export async function phoneAuthChecks({ root, instance, check }) {
  const compiled = (name) => import(pathToFileURL(resolve(root, 'dist', name)).href);
  const { AppModule } = await compiled('app.module.js');
  const { configureApp } = await compiled('bootstrap.js');
  const { AUTH_CONFIG } = await compiled('auth/auth-config.js');
  const { AUTH_CLOCK } = await compiled('auth/auth-error.js');
  const { PASSWORD_ENGINE } = await compiled('auth/password-hasher.js');
  const { PHONE_DELIVERY } = await compiled('auth/phone-auth.service.js');
  const { PrismaService } = await compiled('prisma/prisma.service.js');
  const database = await instance.createDatabase();
  assert.equal((await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) } })).code, 0);
  const saved = new Map(['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'].map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test';
  process.env.PORT = '3001';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', phoneMode: 'test', legacyPhoneWritesDisabled: true,
    activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  let now = Date.now();
  let failDelivery = false;
  const sent = new Map();
  let app;
  const fixtureEngine = async (password, salt) => createHash('sha512').update(salt).update(password).digest();
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(AUTH_CLOCK).useValue(() => new Date(now))
      .overrideProvider(PASSWORD_ENGINE).useValue(fixtureEngine)
      .overrideProvider(PHONE_DELIVERY).useValue({ async deliver(message) {
        if (failDelivery) throw new Error('Simulated SMS rejection');
        sent.set(message.challengeId, message);
      } }).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
    const db = app.get(PrismaService);
    const api = request(app.getHttpServer());
    const post = (path, data, token, requestKey = key()) => {
      const r = api.post('/auth/' + path).set('Idempotency-Key', requestKey);
      if (token) r.set('Authorization', 'Bearer ' + token);
      return r.send(data);
    };
    const get = (path, token) => api.get('/auth/' + path).set('Authorization', 'Bearer ' + token);
    const login = async (account, password) => {
      const result = await post('login', { account, password }).expect(200);
      return result.body.data.token;
    };
    const timeAdvance = (seconds) => { now += seconds * 1000; };
    const issue = async (route, body, token, purpose) => {
      const send = post('phone/' + route, body, token);
      if (purpose === 'password-reset') send.set('X-Phone-Reset-Feedback', 'binding-v1');
      const result = await send.expect(202);
      const challengeId = result.body.data.challengeId;
      for (let i = 0; i < 100; i += 1) {
        const row = await db.phoneAuthChallenge.findUnique({ where: { id: challengeId } });
        if (row?.state === 'active') break;
        await new Promise((done) => setTimeout(done, 25));
      }
      const message = sent.get(challengeId);
      assert.ok(message, purpose);
      assert.equal(message.purpose, purpose);
      return { challengeId, code: message.code };
    };

    await check('手机号注册、重置、改密和换绑提交事务、撤销会话及幂等回执', async () => {
      const account = 'phone_flow_user';
      const phone = '+8613700000021';
      const next = '+8613700000022';
      const reg = { account, phone, password: oldPassword };
      const registration = await issue('registration/challenges', reg, undefined, 'registration');
      const registrationKey = key();
      const confirm = { ...reg, ...registration };
      const regResults = await Promise.all([post('phone/registration/confirm', confirm, undefined, registrationKey),
        post('phone/registration/confirm', confirm)]);
      assert.deepEqual(regResults.map((r) => r.status).sort(), [201, 400]);
      await post('phone/registration/confirm', confirm, undefined, registrationKey).expect(regResults[0].status);
      let token = await login(account, oldPassword);
      assert.deepEqual((await get('me', token).expect(200)).body.data.phoneBinding, { state: 'bound', maskedPhone: '137****0021' });
      timeAdvance(61);
      const change = await issue('password-change/challenges', { oldPassword }, token, 'password-change');
      await post('phone/password-change/confirm', { ...change, oldPassword: thirdPassword, newPassword }, token).expect(409);
      const changeKey = key();
      await post('phone/password-change/confirm', { ...change, oldPassword, newPassword }, token, changeKey).expect(200);
      await get('me', token).expect(401);
      token = await login(account, newPassword);
      assert.deepEqual((await get('phone/operation-receipts/' + changeKey, token).expect(200)).body.data, { changed: true });

      timeAdvance(61);
      const rebind = { oldPassword: newPassword, newPhone: next };
      const oldProof = await issue('rebind/old-challenges', rebind, token, 'rebind-old');
      const { challengeId: oldChallengeId, code: oldCode } = oldProof;
      const newProof = await issue('rebind/new-challenges', { ...rebind, oldChallengeId, oldCode }, token, 'rebind-new');
      await post('phone/rebind/new-challenges', { ...rebind, oldChallengeId, oldCode }, token).expect(400);
      const rebindKey = key();
      await post('phone/rebind/confirm', { ...rebind, oldChallengeId, newChallengeId: newProof.challengeId, newCode: newProof.code },
        token, rebindKey).expect(200);
      await get('me', token).expect(401);
      token = await login(account, newPassword);
      assert.deepEqual((await get('phone/operation-receipts/' + rebindKey, token).expect(200)).body.data, { rebound: true });
      timeAdvance(61);
      const old = await post('phone/password-reset/challenges', { account, phone }).expect(202);
      assert.deepEqual(Object.keys(old.body.data).sort(), ['challengeId', 'expiresAt', 'retryAfterSeconds']);
      const unknownBody = { account: 'missing_phone_user', phone: '+8613700000024' };
      const unknownKey = key();
      const fake = await post('phone/password-reset/challenges', unknownBody, undefined, unknownKey).expect(202);
      const replay = await post('phone/password-reset/challenges', unknownBody, undefined, unknownKey).expect(202);
      assert.deepEqual(replay.body.data, fake.body.data);
      assert.deepEqual(Object.keys(fake.body.data).sort(), Object.keys(old.body.data).sort());
      assert.equal(sent.has(fake.body.data.challengeId), false);
      await post('phone/password-reset/confirm', { account, phone, challengeId: old.body.data.challengeId, code: oldCode,
        newPassword: thirdPassword }).expect(400);
      timeAdvance(61);
      const mismatchKey = key();
      const checkedReset = (data, requestKey = key()) => post('phone/password-reset/challenges', data, undefined, requestKey)
        .set('X-Phone-Reset-Feedback', 'binding-v1');
      const sentBeforeMismatch = sent.size;
      const mismatch = await checkedReset({ account, phone }, mismatchKey).expect(400);
      const mismatchReplay = await checkedReset({ account, phone }, mismatchKey).expect(400);
      const unknown = await checkedReset(unknownBody).expect(400);
      assert.equal(mismatch.body.error.code, 'PHONE_RESET_MISMATCH');
      assert.deepEqual(mismatchReplay.body.error, mismatch.body.error);
      assert.deepEqual(unknown.body.error, mismatch.body.error);
      assert.equal(sent.size, sentBeforeMismatch);
      await checkedReset({ account, phone }).expect(429);
      timeAdvance(61);
      const reset = { account, phone: next };
      const resetProof = await issue('password-reset/challenges', reset, undefined, 'password-reset');
      const resetBody = { ...reset, ...resetProof, newPassword: thirdPassword };
      const resetKey = key();
      await post('phone/password-reset/confirm', resetBody, undefined, resetKey).expect(200);
      await post('phone/password-reset/confirm', resetBody, undefined, resetKey).expect(200);
      await get('me', token).expect(401);
      await login(account, thirdPassword);
    });

    await check('找回发码的反馈模式纳入幂等语义，跨模式重放不建挑战不重复投递', async () => {
      const account = 'phone_mode_user';
      const phone = '+8613700000031';
      const wrong = '+8613700000032';
      const userId = id();
      const salt = randomBytes(16);
      const passwordHash = ['scrypt', '1', '131072', '8', '1', salt.toString('hex'),
        (await fixtureEngine(Buffer.from(oldPassword), salt)).toString('hex')].join('$');
      await db.user.create({ data: { id: userId, account, passwordHash,
        phoneBinding: { create: { phone, verifiedAt: new Date(now) } } } });
      const checked = (data, requestKey) => post('phone/password-reset/challenges', data, undefined, requestKey)
        .set('X-Phone-Reset-Feedback', 'binding-v1');
      const challengesBefore = await db.phoneAuthChallenge.count({ where: { account } });
      const sentBefore = sent.size;

      // 方向一：先按新版记录 400，再按默认模式重放同一标识，必须按内容不同拒绝。
      const mismatchKey = key();
      await checked({ account, phone: wrong }, mismatchKey).expect(400);
      const crossToDefault = await post('phone/password-reset/challenges', { account, phone: wrong }, undefined, mismatchKey);
      assert.equal(crossToDefault.status, 409);
      assert.equal(crossToDefault.body.error.code, 'IDEMPOTENCY_CONFLICT');
      timeAdvance(61);

      // 方向二：先按默认模式受理 202，再按新版重放同一标识，同样拒绝且不改变原回执。
      const acceptedKey = key();
      const accepted = await post('phone/password-reset/challenges', { account, phone }, undefined, acceptedKey).expect(202);
      const crossToFeedback = await checked({ account, phone }, acceptedKey);
      assert.equal(crossToFeedback.status, 409);
      assert.equal(crossToFeedback.body.error.code, 'IDEMPOTENCY_CONFLICT');
      // 默认模式已受理，原回执保持可重放。
      const defaultReplay = await post('phone/password-reset/challenges', { account, phone }, undefined, acceptedKey).expect(202);
      assert.deepEqual(defaultReplay.body.data, accepted.body.data);
      // 同模式重放新版 400 仍还原原结果。
      const feedbackReplay = await checked({ account, phone: wrong }, mismatchKey).expect(400);
      assert.equal(feedbackReplay.body.error.code, 'PHONE_RESET_MISMATCH');

      // 跨模式重放不得创建挑战、不得重复投递。
      assert.equal(await db.phoneAuthChallenge.count({ where: { account } }), challengesBefore + 1);
      assert.equal(sent.size, sentBefore + 1);
      assert.equal(sent.has(accepted.body.data.challengeId), true);

      // 不匹配回执按成功形态落库：旧版本读回执时得到同形 202，不会因未知结果码抛 503。
      const receipt = await db.authRequest.findUnique({ where: { keyHash: createHash('sha256').update(mismatchKey).digest('hex') } });
      assert.equal(receipt.state, 'succeeded');
      assert.equal(receipt.resultCode, 'PHONE_RESET_MISMATCH');
      const stored = receipt.result;
      assert.equal(typeof stored.challengeId, 'string');
      assert.match(stored.challengeId, /^[a-f0-9]{32}$/);
      assert.ok(Number.isFinite(Date.parse(stored.expiresAt)));
      assert.equal(stored.variant, 'binding-v1');
      // 假挑战不持有真实授权，确认时按统一失败语义处理。
      await post('phone/password-reset/confirm', { account, phone: wrong, challengeId: stored.challengeId,
        code: '000000', newPassword: thirdPassword }).expect(400);
      assert.equal(await db.phoneAuthChallenge.count({ where: { account } }), challengesBefore + 1);
    });

    await check('首次绑定、关闭短信后保持账号登录、旧写路由关闭及短信故障降级', async () => {
      const account = 'legacy_phone_user';
      const userId = id();
      const salt = randomBytes(16);
      const passwordHash = ['scrypt', '1', '131072', '8', '1', salt.toString('hex'),
        (await fixtureEngine(Buffer.from(oldPassword), salt)).toString('hex')].join('$');
      await db.user.create({ data: { id: userId, account, passwordHash,
        contacts: { create: { id: id(), type: 'email', contact: 'legacy100@example.invalid', verifiedAt: new Date(now) } } } });
      const token = await login(account, oldPassword);
      assert.deepEqual((await get('me', token).expect(200)).body.data.phoneBinding, { state: 'unbound', maskedPhone: null });
      await post('phone/password-change/challenges', { oldPassword }, token).expect(409);
      const input = { phone: '+8613700000023', oldPassword };
      const proof = await issue('binding/challenges', input, token, 'binding');
      await post('phone/binding/confirm', { ...input, ...proof }, token).expect(200);
      await get('me', token).expect(200);
      assert.ok(await db.userContact.findUnique({ where: { userId_type: { userId, type: 'email' } } }));
      timeAdvance(61);
      failDelivery = true;
      await post('phone/password-change/challenges', { oldPassword }, token).expect(503);
      assert.equal(await db.phoneAuthChallenge.count({ where: { userId, purpose: 'password-change', state: 'active' } }), 0);
      await login(account, oldPassword);
      config.phoneMode = 'disabled';
      await post('phone/password-change/challenges', { oldPassword }, token).expect(503);
      await post('password/change', { oldPassword, newPassword }, token).expect(503);
      await login(account, oldPassword);
    });
  } finally {
    await app?.close();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
