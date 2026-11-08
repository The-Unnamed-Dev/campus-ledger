// 真实 MySQL + Nest HTTP + Metro 产物；受控同进程 TestInbox 不暴露任何取码 API。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { startInstance } from '../../server/scripts/db/instance.mjs';
import { command, migrate } from '../../server/scripts/db/command.mjs';

const appRoot = fileURLToPath(new URL('../', import.meta.url));
const serverRoot = resolve(appRoot, '../server');
const requireApp = createRequire(join(appRoot, 'package.json'));
const requireServer = createRequire(join(serverRoot, 'package.json'));
requireServer('reflect-metadata');
const { Test } = requireServer('@nestjs/testing');
const sharp = requireServer('sharp');
const code = name =>
  import(new URL(`../../server/dist/${name}`, import.meta.url));
const { AppModule } = await code('app.module.js');
const { configureApp } = await code('bootstrap.js');
const { AUTH_CONFIG } = await code('auth/auth-config.js');
const { AUTH_CLOCK } = await code('auth/auth-error.js');
const { AUTH_DELIVERY } = await code('auth/delivery.js');
const { RESET_LINK } = await code('auth/password-reset.service.js');
const { PrismaService } = await code('prisma/prisma.service.js');
const key = () => randomBytes(24).toString('base64url');
const output = await mkdtemp(join(tmpdir(), 'account-http-'));
const storage = resolve(
  serverRoot,
  '../../../..',
  'output',
  `.issue40-avatar-${randomBytes(8).toString('hex')}`,
);
let instance, app;
let testNow = Date.now();
let phase = '初始化';
try {
  instance = await startInstance();
  const database = await instance.createDatabase();
  // 独占实例的管理连接有空闲预算；CLI 迁移运行期间保持该连接活跃，不调整服务端门禁或超时。
  let heartbeat = Promise.resolve(),
    heartbeatError;
  const heartbeatTimer = setInterval(() => {
    heartbeat = heartbeat
      .then(() => instance.query(database, 'SELECT 1'))
      .then(() => undefined)
      .catch(error => {
        heartbeatError = error;
      });
  }, 5000);
  let migration;
  try {
    migration = await migrate({
      root: serverRoot,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: instance.url(database),
      },
    });
  } finally {
    clearInterval(heartbeatTimer);
    await heartbeat;
  }
  if (heartbeatError) {
    throw new Error('临时测试数据库保活失败');
  }
  assert.equal(migration.code, 0, '账号联调数据库迁移失败');
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: await instance.runtimeUrl(database),
    DB_AUTH_RSA_PUBLIC_KEY: (
      await instance.query(
        database,
        "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'",
      )
    )[0].Value,
    AVATAR_STORAGE_ROOT: storage,
    AVATAR_STORAGE_PERSISTENT: 'confirmed',
    AVATAR_STORAGE_CAPACITY_BYTES: '33554432',
  });
  await mkdir(storage, { recursive: true });
  const init = await command(
    process.execPath,
    [join(serverRoot, 'scripts/avatar-storage.mjs'), 'init'],
    { cwd: serverRoot, env: process.env, timeout: 15000 },
  );
  assert.equal(init.code, 0, '头像测试目录准备失败');
  const builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AUTH_CLOCK)
    .useValue(() => new Date(testNow))
    .overrideProvider(AUTH_CONFIG)
    .useValue({
      mode: 'test',
      activeKeyId: 'v1',
      keys: new Map([['v1', randomBytes(32)]]),
    })
    .overrideProvider(RESET_LINK)
    .useValue('https://account.example.test/reset');
  const module = await builder.compile();
  app = module.createNestApplication();
  app.useLogger(false);
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  const inbox = app.get(AUTH_DELIVERY),
    prisma = app.get(PrismaService);

  phase = 'Metro 打包';
  const bundle = join(output, 'account.bundle');
  execFileSync(
    process.execPath,
    [
      requireApp.resolve('@react-native-community/cli/build/bin.js'),
      'bundle',
      '--platform',
      'android',
      '--dev',
      'true',
      '--minify',
      'false',
      '--entry-file',
      'integration/account-http-entry.js',
      '--bundle-output',
      bundle,
      '--max-workers',
      '2',
    ],
    {
      cwd: appRoot,
      env: { ...process.env, NODE_ENV: 'development', API_BASE_URL: baseUrl },
      stdio: 'pipe',
      timeout: 120000,
    },
  );
  const sandbox = { URL, AbortController, setTimeout, clearTimeout, console };
  sandbox.global = sandbox;
  vm.runInNewContext(await readFile(bundle, 'utf8'), sandbox, {
    timeout: 10000,
  });
  const {
    ApiClient,
    SessionManager,
    NativeHeaders,
    parseResetLink,
    changePassword,
    PasswordReset,
  } = sandbox.__accountHttpIntegration;
  sandbox.Headers = NativeHeaders;
  const fetchImpl = (url, options) => {
    const headers = {};
    new NativeHeaders(options.headers).forEach((value, name) => {
      headers[name] = value;
    });
    return fetch(url, { ...options, headers });
  };
  const anonymous = new ApiClient({ baseUrl, fetchImpl });
  const options = requestKey => ({
    headers: { 'Idempotency-Key': requestKey },
  });
  const account = `app_${randomBytes(6).toString('hex')}`;
  const form = {
    account,
    password: 'Account integration 8!',
    contactType: 'email',
    contact: `${account}@example.test`,
  };

  phase = '注册验证';
  const challenge = await anonymous.post(
    '/auth/registration-challenges',
    form,
    options(key()),
  );
  const message = inbox.take(challenge.challengeId);
  assert.ok(message?.code);
  const registerKey = key();
  const confirm = {
    ...form,
    challengeId: challenge.challengeId,
    code: message.code,
  };
  await anonymous.post('/auth/register', confirm, options(registerKey));
  await anonymous.post('/auth/register', confirm, options(registerKey));
  assert.equal(await prisma.user.count({ where: { account } }), 1);
  console.log('PASS 真实注册验证码消费及同键重放');

  let vault = { revocations: [], changes: [] };
  const store = {
    read: async () => vault,
    write: async next => {
      vault = next;
    },
  };
  const manager = new SessionManager(baseUrl, store, fetchImpl);
  phase = '登录与资料';
  await manager.restore();
  await manager.login({ account, password: form.password }, key());
  assert.equal(manager.snapshot().status, 'authenticated');
  let scope = manager.scope();
  let profile = await scope.client.get('/users/me');
  assert.equal(profile.account, account);
  const patch = { version: profile.version, school: '同济大学', grade: '大二' },
    patchKey = key();
  await scope.client.patch('/users/me', patch, options(patchKey));
  await scope.client.patch('/users/me', patch, options(patchKey));
  profile = await scope.client.get('/users/me');
  assert.equal(profile.school, '同济大学');
  const png = await sharp({
    create: { width: 24, height: 24, channels: 3, background: '#383676' },
  })
    .png()
    .toBuffer();
  const image = new Blob([png], { type: 'image/png' });
  await scope.client.putImage('/users/me/avatar', image, {
    headers: {
      'Content-Type': 'image/png',
      'Idempotency-Key': key(),
      'X-Profile-Version': String(profile.version),
    },
  });
  profile = await scope.client.get('/users/me');
  assert.ok(profile.avatarUrl);
  const avatar = await scope.client.getImage(profile.avatarUrl);
  assert.equal(avatar.type, 'image/png');
  assert.ok(avatar.size > 0);
  const restored = new SessionManager(baseUrl, store, fetchImpl);
  await restored.restore();
  assert.equal(restored.snapshot().status, 'authenticated');
  await restored.logout();
  assert.equal(restored.snapshot().status, 'guest');
  assert.equal(vault.active, undefined);
  await assert.rejects(
    scope.client.getImage(profile.avatarUrl),
    error => error.status === 401,
  );
  console.log('PASS 真实登录→资料保存/重放→二进制头像→冷启动确认→登出撤销');

  phase = '改密及回执';
  const changed = new SessionManager(baseUrl, store, fetchImpl);
  await changed.restore();
  await changed.login({ account, password: form.password }, key());
  const changeKey = key();
  const oldChangeToken = changed.scope().token;
  await changePassword(
    changed,
    account,
    { oldPassword: form.password, newPassword: 'Changed integration 9!' },
    changeKey,
  );
  assert.equal(changed.snapshot().status, 'guest');
  assert.equal(vault.active, undefined);
  await assert.rejects(
    new ApiClient({
      baseUrl,
      fetchImpl,
      tokenProvider: () => oldChangeToken,
    }).get('/auth/me'),
    error => error.status === 401,
  );
  await changed.login({ account, password: 'Changed integration 9!' }, key());
  await changed
    .scope()
    .client.get(`/auth/password/change-receipts/${changeKey}`);
  await changed.clearChange(account);
  console.log('PASS 真实改密、旧会话失效、重新登录及原回执确认');

  phase = '找回与重置';
  // 遵守跨用途发送间隔，以受控时钟模拟用户等待后再申请。
  testNow += 61000;
  const resetKey = key();
  await anonymous.post(
    '/auth/password-reset-requests',
    { account, contactType: form.contactType, contact: form.contact },
    options(resetKey),
  );
  let resetMessage;
  for (let count = 0; count < 200 && !resetMessage; count++) {
    const challengeRow = await prisma.authChallenge.findFirst({
      where: { account, purpose: 'password_reset', state: 'active' },
    });
    if (challengeRow) {
      resetMessage = inbox.take(challengeRow.id);
    }
    if (!resetMessage) {
      await new Promise(done => setTimeout(done, 50));
    }
  }
  assert.ok(resetMessage?.resetLink);
  const secret = parseResetLink(
    resetMessage.resetLink,
    'https://account.example.test/reset',
  );
  assert.ok(secret);
  const resetBody = { ...secret, password: 'Reset integration 10!' },
    resetOperation = key();
  await new PasswordReset(changed).submit(resetBody, resetOperation);
  assert.equal(changed.snapshot().status, 'guest');
  assert.equal(vault.active, undefined);
  await anonymous.post(
    '/auth/password-resets',
    resetBody,
    options(resetOperation),
  );
  await changed.logout();
  await changed.login({ account, password: resetBody.password }, key());
  await changed.logout();
  console.log('PASS 真实找回后台投递→严格链接解析→重置重放→新密码登录');
  console.log(
    'PASS 账号 HTTP 联调完成；安全存储使用测试适配器，域名系统验证另行验收',
  );
} catch (error) {
  console.error(
    `FAIL 账号 HTTP 联调：${phase}（${
      error?.code ?? error?.name ?? 'unknown'
    }）`,
  );
  process.exitCode = 1;
} finally {
  await app?.close();
  await instance?.dispose();
  if (
    dirname(storage) === resolve(serverRoot, '../../../..', 'output') &&
    storage.includes('.issue40-avatar-')
  ) {
    await rm(storage, { recursive: true, force: true });
  }
  if (
    dirname(output) === resolve(tmpdir()) &&
    output.startsWith(join(tmpdir(), 'account-http-'))
  ) {
    await rm(output, { recursive: true, force: true });
  }
}
