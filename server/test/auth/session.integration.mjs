// Run against an isolated disposable database after applying the existing migrations.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../dist/app.module.js';
import { configureApp } from '../../dist/bootstrap.js';
import { AUTH_CONFIG } from '../../dist/auth/auth-config.js';
import { PasswordHasher } from '../../dist/auth/password-hasher.js';
import { PrismaService } from '../../dist/prisma/prisma.service.js';

const target = new URL(process.env.DATABASE_URL ?? '');
if (target.hostname !== '127.0.0.1' || target.port !== '33317' || !/^\/issue30_test[0-9]*$/.test(target.pathname)) {
  throw new Error('Integration test requires an isolated issue30_test database on 127.0.0.1:33317');
}
process.env.NODE_ENV = 'test';
// Deterministic test-only key allows reruns against the same disposable database.
const config = { mode: 'disabled', activeKeyId: 'integration', keys: new Map([['integration', Buffer.alloc(32, 0x42)]]) };
const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
const app = module.createNestApplication();
app.useLogger(false); configureApp(app); await app.init();
const prisma = app.get(PrismaService);
const hasher = app.get(PasswordHasher);
const suffix = randomBytes(8).toString('hex');
const account = `test_${suffix}`;
const password = `testing ${suffix}`;
const id = randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');
const login = (requestId, pass = password) => request(app.getHttpServer()).post('/auth/login')
  .set('Idempotency-Key', requestId).send({ account, password: pass });
const me = (token) => request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
const logout = (token) => request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${token}`);
try {
  await prisma.user.create({ data: { id, account, passwordHash: await hasher.hash(password) } });
  const firstKey = key();
  const first = await login(firstKey); assert.equal(first.status, 200);
  assert.equal((await login(firstKey, 'different password')).status, 409);
  const other = await login(key()); assert.equal(other.status, 200);
  const replacement = await login(firstKey); assert.equal(replacement.status, 200);
  assert.notEqual(first.body.data.token, replacement.body.data.token);
  assert.equal((await me(first.body.data.token)).status, 401);
  assert.equal((await me(other.body.data.token)).status, 200);
  assert.equal((await me(replacement.body.data.token)).status, 200);
  const simultaneous = await Promise.all([logout(replacement.body.data.token), logout(replacement.body.data.token), me(replacement.body.data.token)]);
  assert.equal(simultaneous[0].status, 200); assert.equal(simultaneous[1].status, 200);
  assert.ok([200, 401].includes(simultaneous[2].status));
  assert.equal((await me(replacement.body.data.token)).status, 401);
  assert.equal((await me(other.body.data.token)).status, 200);
  await prisma.authSession.updateMany({ where: { userId: id }, data: { lastUsedAt: new Date(Date.now() - 86400000) } });
  assert.equal((await me(other.body.data.token)).status, 401);
  let notifyVerified, resumeVerification;
  const verified = new Promise((resolve) => { notifyVerified = resolve; });
  const resume = new Promise((resolve) => { resumeVerification = resolve; });
  const originalVerify = hasher.verify.bind(hasher);
  hasher.verify = async (...args) => {
    const result = await originalVerify(...args);
    notifyVerified();
    await resume;
    return result;
  };
  const pending = login(key()).then((response) => response);
  await verified;
  await prisma.user.update({ where: { id }, data: { securityVersion: { increment: 1 } } });
  resumeVerification();
  assert.equal((await pending).status, 401);
  hasher.verify = originalVerify;
  const throttleAccount = `other_${suffix}`;
  const throttle = (pass) => request(app.getHttpServer()).post('/auth/login')
    .set('Idempotency-Key', key()).send({ account: throttleAccount, password: pass });
  for (let i = 0; i < 5; i++) assert.equal((await throttle(`wrong ${i}`)).status, 401);
  assert.equal((await throttle(password)).status, 429);
  console.log('Isolated MariaDB: login, replacement, multi-session, concurrent logout, idle expiry, version race and throttling passed');
} finally {
  await app.close();
}
