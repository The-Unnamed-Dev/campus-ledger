import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';
import { verifyEngagementRoles } from '../../scripts/db/engagement-roles.mjs';

export async function engagementChecks({ root, instance, check }) {
  const code = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG, sha256 } = await code('auth/auth-config.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { PointsService } = await code('engagement/points.service.js');
  const { EngagementWorker } = await code('engagement/engagement.module.js');
  const { ENGAGEMENT_CLOCK, databaseNow, recordActivity } = await code('engagement/activity.js');
  const { SessionService } = await code('auth/session.service.js');
  const { businessDay, dayDate } = await code('engagement/rules.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const db = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'ENGAGEMENT_ENABLED', 'IMPORT_CONFIRM_ENABLED',
    'ENGAGEMENT_CHECK_INS_ENABLED', 'ENGAGEMENT_RESERVATIONS_ENABLED', 'ENGAGEMENT_CONSUMER_ENABLED'];
  names.push('ENGAGEMENT_RECORD_TASK_START_DAY');
  const previous = new Map(names.map(name => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.ENGAGEMENT_ENABLED = 'true'; process.env.IMPORT_CONFIRM_ENABLED = 'true';
  process.env.DATABASE_URL = await instance.runtimeUrl(db);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  let clock, app, peer;
  const warnings = [];
  const safeLogger = { log() {}, error() {}, warn(message) { if (typeof message === 'string' && message.startsWith('ENGAGEMENT_')) { warnings.push(message); console.log(message); } } };
  const auth = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const open = async () => {
    const built = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(auth)
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true })
      .overrideProvider(EngagementWorker).useValue({})
      .overrideProvider(ENGAGEMENT_CLOCK).useValue(tx => clock ? Promise.resolve(clock) : databaseNow(tx)).compile();
    const result = built.createNestApplication();
    result.useLogger(safeLogger);
    configureApp(result); await result.init(); return result;
  };
  try {
    app = await open(); peer = await open();
    const prisma = app.get(PrismaService), points = app.get(PointsService);
    const now = new Date(), day = businessDay(now);
    const users = [ledgerId(), ledgerId()];
    const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
    const sessions = [ledgerId(), ledgerId()];
    for (let i = 0; i < users.length; i++) {
      await prisma.user.create({ data: { id: users[i], account: `points_${i}_${ledgerId().slice(0, 8)}`, passwordHash: 'fixture' } });
      await prisma.authSession.create({ data: { id: sessions[i], userId: users[i], tokenHash: sha256(tokens[i]), securityVersion: 0,
        createdAt: now, lastUsedAt: now, expiresAt: new Date('2099-01-01Z') } });
    }
    const identity = { userId: users[0], sessionId: sessions[0] };
    const get = (path = '/engagement/summary', owner = 0, target = app) => request(target.getHttpServer()).get(path).set('Authorization', `Bearer ${tokens[owner]}`);
    const sign = (key = ledgerKey(), input = { businessDay: day, rulesVersion: 'points-v1' }, target = app) => request(target.getHttpServer())
      .post('/engagement/check-ins').set('Authorization', `Bearer ${tokens[0]}`).set('Idempotency-Key', key).send(input);
    const balance = async () => (await get().expect(200)).body.data.account;
    if (process.env.ENGAGEMENT_BASELINE_SERVER) await check('兼容：真实原 main 服务在新结构上查询和记账，排空旧服务后才启用活动', async () => {
      const baseline = resolve(process.env.ENGAGEMENT_BASELINE_SERVER);
      const require = createRequire(resolve(baseline, 'package.json'));
      const { Test: OldTest } = await import(pathToFileURL(require.resolve('@nestjs/testing')).href);
      const old = file => import(pathToFileURL(resolve(baseline, 'dist', file)).href);
      const { AppModule: OldApp } = await old('app.module.js');
      const { AUTH_CONFIG: OldAuth } = await old('auth/auth-config.js');
      const { LEDGER_CAPABILITY: OldCapability } = await old('ledger/ledger-capability.js');
      const { configureApp: configureOld } = await old('bootstrap.js');
      const oldModule = await OldTest.createTestingModule({ imports: [OldApp] }).overrideProvider(OldAuth).useValue(auth)
        .overrideProvider(OldCapability).useValue({ mutationsEnabled: true }).compile();
      const legacy = oldModule.createNestApplication(); legacy.useLogger(false); configureOld(legacy);
      try {
        await legacy.init();
        await request(legacy.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${tokens[0]}`).expect(200);
        await request(legacy.getHttpServer()).get('/engagement/summary').set('Authorization', `Bearer ${tokens[0]}`).expect(404);
        await request(legacy.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[0]}`)
          .set('Idempotency-Key', ledgerKey()).send({ amount: '1.00', direction: 'expense', occurredOn: '2000-01-01' }).expect(201);
        assert.equal(await prisma.engagementEvent.count(), 0);
      } finally { await legacy.close(); app.useLogger(safeLogger); }
    });
    await check('积分：门禁关闭不伪报零余额，显式启用后新老账号从零开始', async () => {
      await get().expect(503);
      // The control driver may use a local timezone when binding JS Date values.
      // Activation is a database UTC instant, as in the real deployment runbook.
      await instance.query(db, 'UPDATE engagement_control SET started_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=1');
      await points.summary(identity);
      assert.deepEqual(await balance(), { balance: '0', available: '0', reserved: '0', version: 0 });
      assert.equal(await prisma.pointsAccount.count(), 0);
    });
    const key = ledgerKey(); let original;
    await check('积分：两实例同键及不同键并发签到只发一次，流水与余额一致', async () => {
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) => sign(index % 2 ? key : ledgerKey(), undefined, index % 2 ? peer : app)));
      assert.ok(results.every(result => result.status === 200));
      original = (await sign(key).expect(200)).body.data;
      assert.deepEqual((await sign(key).expect(200)).body.data, original);
      assert.equal((await balance()).balance, '20');
      assert.equal(await prisma.pointEntry.count({ where: { userId: users[0] } }), 1);
      assert.equal(await prisma.activityDay.count(), 0, '签到不能创建记账活动');
      assert.equal((await get('/engagement/summary', 1).expect(200)).body.data.account.balance, '0');
      const deviceToken = randomBytes(32).toString('base64url');
      await prisma.authSession.create({ data: { id: ledgerId(), userId: users[0], tokenHash: sha256(deviceToken), securityVersion: 0,
        createdAt: now, lastUsedAt: now, expiresAt: new Date('2099-01-01Z') } });
      const otherDevice = await request(peer.getHttpServer()).post('/engagement/check-ins').set('Authorization', `Bearer ${deviceToken}`)
        .set('Idempotency-Key', ledgerKey()).send({ businessDay: day, rulesVersion: 'points-v1' }).expect(200);
      assert.equal(otherDevice.body.data.granted, false);
      assert.equal(otherDevice.body.data.checkInId, original.checkInId);
    });
    await check('积分：跨日原键恢复原结果；同键改日冲突，新键不能补签', async () => {
      clock = new Date(now.getTime() + 86400000);
      assert.deepEqual((await sign(key).expect(200)).body.data, original);
      const next = businessDay(clock);
      assert.equal((await sign(key, { businessDay: next, rulesVersion: 'points-v1' }).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal((await sign().expect(409)).body.error.code, 'BUSINESS_DAY_CHANGED');
      assert.equal((await sign(ledgerKey(), { businessDay: next, rulesVersion: 'unknown' }).expect(409)).body.error.code, 'POINTS_RULES_CHANGED');
      clock = undefined;
    });
    await check('积分：数据库最小权限强制流水不可改写，越权与非法字段不写入', async () => {
      await assert.rejects(prisma.pointEntry.updateMany({ data: { delta: 999n } }));
      await assert.rejects(prisma.pointEntry.deleteMany());
      await sign(ledgerKey(), { businessDay: day, rulesVersion: 'points-v1', reward: 999 }).expect(400);
      await get('/engagement/summary?userId=victim').expect(400);
      await request(app.getHttpServer()).get('/engagement/summary').expect(401);
      assert.equal((await balance()).balance, '20');
    });
    await check('签到：成功回执损坏时不透传内容、不重新奖励', async () => {
      const where = { userId_keyHash: { userId: users[0], keyHash: sha256(key) } };
      const receipt = await prisma.pointRequest.findUniqueOrThrow({ where });
      await prisma.pointRequest.update({ where, data: { result: { privateFixture: 'must-not-leak' } } });
      try {
        const response = await sign(key).expect(409);
        assert.equal(response.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
        assert.ok(!JSON.stringify(response.body).includes('must-not-leak'));
        assert.equal((await balance()).balance, '20');
      } finally { await prisma.pointRequest.update({ where, data: { result: receipt.result } }); }
    });
    await check('签到：整数上溢与回执写入失败都整体回滚，原键安全恢复', async () => {
      for (const overflow of [true, false]) {
        const userId = ledgerId(), token = randomBytes(32).toString('base64url'), operation = ledgerKey();
        await prisma.user.create({ data: { id: userId, account: `bound_${userId.slice(0, 12)}`, passwordHash: 'fixture' } });
        await prisma.authSession.create({ data: { id: ledgerId(), userId, tokenHash: sha256(token), securityVersion: 0,
          createdAt: now, lastUsedAt: now, expiresAt: new Date('2099-01-01Z') } });
        if (overflow) {
          const maximum = 9223372036854775807n;
          // Maintenance fixture representing a valid, fully reconciled large account.
          await prisma.pointEntry.create({ data: { id: ledgerId(), userId, sequence: 1n, rewardKey: 'fixture:bound', reason: 'import',
            businessDay: dayDate(day), rulesVersion: 'points-v1', delta: maximum, balanceAfter: maximum, createdAt: now } });
          await prisma.pointsAccount.create({ data: { userId, balance: maximum, sequence: 1n, version: 1 } });
        } else await instance.query(db, "CREATE TRIGGER engagement_receipt_failure BEFORE INSERT ON point_requests FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_FAILURE'");
        const submit = () => request(app.getHttpServer()).post('/engagement/check-ins').set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', operation).send({ businessDay: day, rulesVersion: 'points-v1' });
        try {
          await submit().expect(503);
          assert.equal(await prisma.pointRequest.count({ where: { userId } }), 0);
          assert.equal(await prisma.pointEntry.count({ where: { userId } }), overflow ? 1 : 0);
          const account = await prisma.pointsAccount.findUnique({ where: { userId } });
          assert.equal(account?.balance ?? 0n, overflow ? 9223372036854775807n : 0n);
        } finally { if (!overflow) await instance.query(db, 'DROP TRIGGER engagement_receipt_failure'); }
        if (!overflow) {
          const recovered = (await submit().expect(200)).body.data;
          assert.equal(recovered.granted, true);
          assert.deepEqual((await submit().expect(200)).body.data, recovered);
          assert.equal(await prisma.pointEntry.count({ where: { userId } }), 1);
        }
      }
    });
    await check('暂停：可分别停止新签到与新预留，摘要和流水仍可核对', async () => {
      const count = await prisma.pointEntry.count();
      process.env.ENGAGEMENT_CHECK_INS_ENABLED = 'false';
      process.env.ENGAGEMENT_RESERVATIONS_ENABLED = 'false';
      try {
        await get().expect(200); await get('/engagement/points/entries').expect(200);
        await sign().expect(503);
        await assert.rejects(points.reserveAnswer(identity, ledgerId()), error => error.getStatus() === 503);
        assert.equal(await prisma.pointEntry.count(), count);
      } finally { delete process.env.ENGAGEMENT_CHECK_INS_ENABLED; delete process.env.ENGAGEMENT_RESERVATIONS_ENABLED; }
    });
    const postEntry = (key = ledgerKey(), owner = 0) => request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[owner]}`)
      .set('Idempotency-Key', key).send({ amount: '1.00', direction: 'expense', occurredOn: '2000-01-01' });
    await check('活动：真实手工记账事务采集今天，补录历史只记今天，原键不重复事件', async () => {
      const operation = ledgerKey(); await postEntry(operation).expect(201); await postEntry(operation).expect(201);
      assert.equal(await prisma.activityDay.count({ where: { userId: users[0] } }), 1);
      assert.equal(await prisma.engagementEvent.count({ where: { userId: users[0] } }), 1);
      assert.equal((await get().expect(200)).body.data.streak.currentDays, 1);
    });
    await check('活动：事件持久化故障使账目和活动整体回滚，修复后原键可恢复', async () => {
      const count = await prisma.ledgerEntry.count(), operation = ledgerKey();
      await instance.query(db, "CREATE TRIGGER engagement_inject_failure BEFORE INSERT ON engagement_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_FAILURE'");
      process.env.ENGAGEMENT_ENABLED = 'false';
      try {
        await postEntry(operation).expect(503); assert.equal(await prisma.ledgerEntry.count(), count);
        await postEntry(ledgerKey(), 1).expect(503);
        assert.equal(await prisma.activityDay.count({ where: { userId: users[1] } }), 0);
        assert.equal(await prisma.engagementEvent.count({ where: { userId: users[1] } }), 0);
      }
      finally { process.env.ENGAGEMENT_ENABLED = 'true'; await instance.query(db, 'DROP TRIGGER engagement_inject_failure'); }
      await postEntry(operation).expect(201); assert.equal(await prisma.ledgerEntry.count(), count + 1);
    });
    await check('任务：真实 Excel 上传未奖励，确认后才 pending，原键重放和重复消费不重复奖励', async () => {
      const { zip, workbook, ROW } = await import('../imports/xlsx-fixture.ts');
      const row = [...ROW]; row[8] = '420000000000000000000000009601';
      const bytes = zip(workbook({ rows: [row] }));
      const upload = (file = bytes) => request(app.getHttpServer()).post('/imports').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(file);
      const created = (await upload().expect(201)).body.data;
      assert.equal((await get().expect(200)).body.data.tasks.find(task => task.kind === 'import').state, 'incomplete');
      const batch = await prisma.importBatch.findUniqueOrThrow({ where: { id: created.id } });
      const rewardPath = `/engagement/imports/${batch.id}`;
      await get(rewardPath).expect(404);
      const confirmationKey = ledgerKey();
      const confirm = () => request(app.getHttpServer()).post(`/imports/${batch.id}/confirm`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', confirmationKey).send({ version: batch.version });
      process.env.ENGAGEMENT_ENABLED = 'false';
      process.env.ENGAGEMENT_CONSUMER_ENABLED = 'false';
      try {
        const before = await prisma.engagementEvent.count({ where: { kind: 'ledger', userId: users[0] } });
        await postEntry().expect(201);
        await postEntry(ledgerKey(), 1).expect(201);
        assert.equal(await prisma.activityDay.count({ where: { userId: users[1], businessDay: dayDate(day) } }), 1);
        await confirm().expect(201); await confirm().expect(201);
        await get().expect(503); await sign().expect(503);
        await assert.rejects(points.reserveAnswer(identity, ledgerId()), error => error.getStatus() === 503);
        await points.sweep();
        assert.equal(await prisma.engagementEvent.count({ where: { kind: 'ledger', userId: users[0] } }), before + 1);
        assert.equal(await prisma.pointEntry.count({ where: { userId: users[0], reason: 'import' } }), 0);
      } finally { process.env.ENGAGEMENT_ENABLED = 'true'; delete process.env.ENGAGEMENT_CONSUMER_ENABLED; }
      assert.equal((await get('/engagement/summary', 1).expect(200)).body.data.streak.currentDays, 1);
      await get(rewardPath, 1).expect(404);
      const pending = (await get(rewardPath).expect(200)).body.data;
      assert.deepEqual(pending, { batchId: batch.id, businessDay: day, rulesVersion: 'points-v1', state: 'pending', reward: null, rewardEntryId: null });
      assert.equal(await prisma.engagementEvent.count({ where: { userId: users[0], kind: 'import' } }), 1);
      assert.equal((await get().expect(200)).body.data.tasks.find(task => task.kind === 'import').state, 'pending');
      // Deliver a later eligible batch first: it must never steal the first source batch's daily reward.
      const laterRow = [...row]; laterRow[8] = '420000000000000000000000009603';
      const later = (await upload(zip(workbook({ rows: [laterRow] }))).expect(201)).body.data;
      const laterBatch = await prisma.importBatch.findUniqueOrThrow({ where: { id: later.id } });
      await request(app.getHttpServer()).post(`/imports/${later.id}/confirm`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ version: laterBatch.version }).expect(201);
      await prisma.engagementEvent.updateMany({ where: { userId: users[0], kind: 'import', sourceId: batch.id },
        data: { nextAttemptAt: new Date(Date.now() + 600000) } });
      await points.sweep();
      assert.equal((await get(`/engagement/imports/${later.id}`).expect(200)).body.data.state, 'not_granted');
      assert.equal((await get(rewardPath).expect(200)).body.data.state, 'pending');
      assert.equal(await prisma.pointEntry.count({ where: { userId: users[0], reason: 'import' } }), 0);
      await prisma.engagementEvent.updateMany({ where: { userId: users[0], kind: 'import', sourceId: batch.id }, data: { nextAttemptAt: new Date(0) } });
      await instance.query(db, `CREATE TRIGGER import_task_result_failure BEFORE UPDATE ON engagement_events FOR EACH ROW
        BEGIN IF NEW.kind='import' AND NEW.reward_result IS NOT NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_FAILURE'; END IF; END`);
      try {
        await points.sweep();
        assert.equal(await prisma.pointEntry.count({ where: { userId: users[0], reason: 'import' } }), 0);
        assert.equal((await balance()).balance, '20');
        assert.equal((await get(rewardPath).expect(200)).body.data.state, 'pending');
      } finally { await instance.query(db, 'DROP TRIGGER import_task_result_failure'); }
      await prisma.engagementEvent.updateMany({ where: { userId: users[0], kind: 'import', processedAt: null }, data: { nextAttemptAt: new Date(0) } });
      await Promise.all([points.sweep(), peer.get(PointsService).sweep()]);
      const granted = (await get(rewardPath).expect(200)).body.data;
      assert.equal(granted.state, 'granted'); assert.equal(granted.reward, '20');
      const originalReward = await prisma.pointEntry.findUniqueOrThrow({ where: { id: granted.rewardEntryId } });
      assert.equal(originalReward.userId, users[0]); assert.equal(originalReward.delta.toString(), granted.reward);
      await points.sweep();
      assert.deepEqual((await get(rewardPath).expect(200)).body.data, granted);
      assert.equal((await balance()).balance, '40');
      assert.equal((await get().expect(200)).body.data.tasks.find(task => task.kind === 'import').state, 'completed');
      const duplicate = (await upload().expect(201)).body.data;
      const duplicateBatch = await prisma.importBatch.findUniqueOrThrow({ where: { id: duplicate.id } });
      await request(app.getHttpServer()).post(`/imports/${duplicate.id}/confirm`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ version: duplicateBatch.version }).expect(409);
      assert.equal(await prisma.engagementEvent.count({ where: { userId: users[0], kind: 'import' } }), 2);
      // Another eligible batch on the same day has a durable zero-new-reward result.
      const secondRow = [...row]; secondRow[8] = '420000000000000000000000009602';
      const second = (await upload(zip(workbook({ rows: [secondRow] }))).expect(201)).body.data;
      const secondBatch = await prisma.importBatch.findUniqueOrThrow({ where: { id: second.id } });
      await request(app.getHttpServer()).post(`/imports/${second.id}/confirm`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ version: secondBatch.version }).expect(201);
      await points.sweep();
      assert.deepEqual((await get(`/engagement/imports/${second.id}`).expect(200)).body.data,
        { batchId: second.id, businessDay: day, rulesVersion: 'points-v1', state: 'not_granted', reward: '0', rewardEntryId: null });
      assert.deepEqual((await get(rewardPath).expect(200)).body.data, granted);
      assert.equal((await balance()).balance, '40');
      // Cross-day replay and expiring full import receipts cannot change this batch's attribution.
      clock = new Date(dayDate(day).getTime() + 86400000 + 3600000);
      try {
        await confirm().expect(201);
        assert.deepEqual((await get(rewardPath).expect(200)).body.data, granted);
        await instance.query(db, "UPDATE import_operations SET receipt=NULL,receipt_expires_at=NULL WHERE user_id=? AND operation='confirm' AND batch_id=?", [users[0], batch.id]);
        await confirm().expect(409);
        assert.deepEqual((await get(rewardPath).expect(200)).body.data, granted);
      } finally { clock = undefined; }
      // Mixed-version/old consumers and corrupt evidence are unknown, never a guessed winner or zero.
      const event = await prisma.engagementEvent.findUniqueOrThrow({ where: { userId_kind_sourceId: { userId: users[0], kind: 'import', sourceId: batch.id } } });
      try {
        await instance.query(db, 'UPDATE engagement_events SET reward_result=NULL WHERE id=?', [event.id]);
        assert.equal((await get(rewardPath).expect(200)).body.data.state, 'unavailable');
        await prisma.engagementEvent.update({ where: { id: event.id }, data: { rewardResult: { privateFixture: 'must-not-leak' } } });
        const unavailable = (await get(rewardPath).expect(200)).body.data;
        assert.equal(unavailable.state, 'unavailable'); assert.equal(unavailable.reward, null);
        assert.ok(!JSON.stringify(unavailable).includes('must-not-leak'));
        await prisma.engagementEvent.update({ where: { id: event.id }, data: { rewardResult: { granted: true, reward: '999', rewardEntryId: granted.rewardEntryId } } });
        assert.equal((await get(rewardPath).expect(200)).body.data.state, 'unavailable');
      } finally { await prisma.engagementEvent.update({ where: { id: event.id }, data: { rewardResult: event.rewardResult } }); }
      assert.deepEqual((await get(rewardPath).expect(200)).body.data, granted);
    });
    await check('激励：完整持久活动事实不受投递顺序影响，7/14 天各奖一次', async () => {
      const dates = Array.from({ length: 14 }, (_, i) => new Date(dayDate(day).getTime() - (13 - i) * 86400000));
      for (const date of dates) await prisma.activityDay.upsert({ where: { userId_businessDay: { userId: users[0], businessDay: date } },
        create: { userId: users[0], businessDay: date, rulesVersion: 'points-v1' }, update: {} });
      for (const date of [dates[13], dates[0], dates[6]]) await prisma.engagementEvent.create({ data: { id: ledgerId(), userId: users[0],
        sourceId: ledgerId(), kind: 'ledger', businessDay: date, createdAt: now, nextAttemptAt: new Date(0) } });
      await points.sweep(); await points.sweep();
      assert.equal(await prisma.pointEntry.count({ where: { userId: users[0], reason: 'streak' } }), 2);
      assert.equal((await get().expect(200)).body.data.streak.currentDays, 14);
      assert.equal((await balance()).balance, '80');
    });
    await check('额度：并发预留不透支、有效首问净变动为零，重复结算不重复扣奖', async () => {
      const operations = Array.from({ length: 5 }, ledgerId);
      const attempts = await Promise.allSettled(operations.map(op => points.reserveAnswer(identity, op)));
      assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 4);
      assert.equal((await balance()).available, '0');
      const op = operations[attempts.findIndex(item => item.status === 'fulfilled')];
      assert.equal((await points.reserveAnswer(identity, op)).created, false);
      assert.equal((await balance()).reserved, '80');
      await prisma.$transaction(tx => points.settleAnswer(tx, identity, op));
      await prisma.$transaction(tx => points.settleAnswer(tx, identity, op));
      assert.equal((await balance()).balance, '80');
      for (const operation of operations) await points.releaseAnswer(identity, operation);
      assert.equal((await balance()).reserved, '0');
      const second = ledgerId(); await points.reserveAnswer(identity, second);
      await prisma.$transaction(tx => points.settleAnswer(tx, identity, second));
      assert.equal((await balance()).balance, '60');
    });
    await check('额度：结算事务失败完全回滚，失败释放和到期恢复不扣分，迟到回答不能结算', async () => {
      const op = ledgerId(); await points.reserveAnswer(identity, op);
      const before = await balance();
      await assert.rejects(prisma.$transaction(async tx => { await points.settleAnswer(tx, identity, op); throw new Error('FIXTURE_AFTER_SETTLE'); }));
      assert.deepEqual(await balance(), before);
      await instance.query(db, 'UPDATE point_reservations SET expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE user_id=? AND operation_id=?', [users[0], op]);
      await Promise.all([points.sweep(), peer.get(PointsService).sweep()]);
      assert.equal((await balance()).reserved, '0');
      await assert.rejects(prisma.$transaction(tx => points.settleAnswer(tx, identity, op)), error => error.getStatus() === 409);
      assert.equal((await balance()).balance, '60');
    });
    await check('流水：快照分页与并发新增隔离、游标签名绑定本人，累计等于余额', async () => {
      const first = (await get('/engagement/points/entries?limit=1').expect(200)).body.data;
      assert.ok(first.nextCursor);
      clock = new Date(now.getTime() + 86400000);
      let later;
      try { later = (await sign(ledgerKey(), { businessDay: businessDay(clock), rulesVersion: 'points-v1' }).expect(200)).body.data; }
      finally { clock = undefined; }
      assert.equal((await balance()).balance, (BigInt(first.snapshot.balance) + 20n).toString());
      const next = `/engagement/points/entries?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`;
      await get(next, 1).expect(400);
      await get(next + 'x').expect(400);
      const seen = [...first.items]; let page = first;
      while (page.nextCursor) { page = (await get(`/engagement/points/entries?limit=2&cursor=${encodeURIComponent(page.nextCursor)}`).expect(200)).body.data;
        assert.deepEqual(page.snapshot, first.snapshot); seen.push(...page.items); }
      assert.equal(new Set(seen.map(item => item.id)).size, seen.length);
      assert.ok(!seen.some(item => item.id === later.rewardEntryId));
      assert.equal(seen.reduce((sum, item) => sum + BigInt(item.delta), 0n).toString(), first.snapshot.balance);
    });
    await check('迁移：DDL 重入保留积分、账号和账务，负余额由数据库拒绝', async () => {
      const before = await prisma.pointEntry.findMany({ orderBy: { id: 'asc' } });
      const sql = await readFile(resolve(root, 'prisma/migrations/20261123120000_engagement/migration.sql'), 'utf8');
      for (const statement of sql.split(';').map(part => part.trim()).filter(Boolean)) await instance.query(db, statement);
      assert.deepEqual(await prisma.pointEntry.findMany({ orderBy: { id: 'asc' } }), before);
      await assert.rejects(prisma.pointsAccount.update({ where: { userId: users[0] }, data: { balance: -1n } }));
      assert.equal((await migrate({ root, env })).code, 0);
    });
    await check('对账：余额与流水不一致时停止积分，原记账仍保留活动事实', async () => {
      const originalAccount = await prisma.pointsAccount.findUniqueOrThrow({ where: { userId: users[0] } });
      await prisma.pointsAccount.update({ where: { userId: users[0] }, data: { balance: originalAccount.balance + 1n } });
      try {
        await get().expect(503);
        await assert.rejects(points.reserveAnswer(identity, ledgerId()), error => error.getStatus() === 503);
        await postEntry().expect(201);
      } finally {
        // Test-only restoration of the intentionally corrupted projection, not a production recovery procedure.
        await prisma.pointsAccount.update({ where: { userId: users[0] }, data: { balance: originalAccount.balance } });
      }
      assert.equal((await balance()).balance, originalAccount.balance.toString());
    });
    await check('权限：库级宽泛 DML 账号不能启用积分，受限流水账号仍可用', async () => {
      const runtime = process.env.DATABASE_URL;
      process.env.DATABASE_URL = await instance.runtimeUrl(db, { databaseWide: true });
      let broad;
      try {
        broad = await open();
        await get('/engagement/summary', 0, broad).expect(503);
      } finally { await broad?.close(); process.env.DATABASE_URL = runtime; }
      await get().expect(200);
    });
    await check('权限：管理预检拒绝未激活角色，不提高运行时 mysql 系统表权限', async () => {
      const user = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      const role = `fixture_${ledgerId().slice(0, 20)}`;
      const query = (sql, params) => instance.query(db, sql, params);
      await verifyEngagementRoles(query, user, '%');
      await assert.rejects(verifyEngagementRoles(query, 'missing_fixture_account', '%'), /ENGAGEMENT_ROLE_CHECK_FAILED/);
      await instance.query(db, `CREATE ROLE '${role}'@'%'`);
      try {
        await instance.query(db, `GRANT UPDATE ON \`${db}\`.point_entries TO '${role}'@'%'`);
        await instance.query(db, `GRANT '${role}'@'%' TO ?@'%'`, [user]);
        assert.equal((await prisma.$queryRaw`SELECT CURRENT_ROLE() AS roles`)[0].roles, 'NONE');
        await assert.rejects(verifyEngagementRoles(query, user, '%'), /ENGAGEMENT_ROLE_CHECK_FAILED/);
        await assert.rejects(prisma.$queryRaw`SELECT COUNT(*) FROM mysql.role_edges`);
      } finally { await instance.query(db, `DROP ROLE '${role}'@'%'`); }
      await verifyEngagementRoles(query, user, '%');
    });
    await check('额度回收：超过一页坏账户不饿死健康账户，修复后回收旧预留且保留证据', async () => {
      await points.sweep();
      const bad = ledgerId(), good = ledgerId();
      for (const [id, amount] of [[bad, 1000n], [good, 20n]]) {
        await prisma.user.create({ data: { id, account: `reaper_${id.slice(0, 20)}`, passwordHash: 'fixture' } });
        await prisma.pointEntry.create({ data: { id: ledgerId(), userId: id, sequence: 1n, rewardKey: 'fixture', reason: 'checkin',
          businessDay: dayDate(day), rulesVersion: 'points-v1', delta: amount, balanceAfter: amount, createdAt: now } });
        await prisma.pointsAccount.create({ data: { userId: id, balance: amount + (id === bad ? 1n : 0n), reserved: amount, sequence: 1n, version: 1 } });
      }
      const expired = new Date(Date.now() - 60000), healthyOp = ledgerId();
      await prisma.pointReservation.createMany({ data: Array.from({ length: 50 }, () => ({ userId: bad, operationId: ledgerId(),
        businessDay: dayDate(day), amount: 20n, state: 'pending', expiresAt: expired })) });
      await prisma.pointReservation.create({ data: { userId: good, operationId: healthyOp,
        businessDay: dayDate(day), amount: 20n, state: 'pending', expiresAt: new Date(expired.getTime() + 1000) } });
      process.env.ENGAGEMENT_ENABLED = 'false'; process.env.ENGAGEMENT_CONSUMER_ENABLED = 'false';
      try { await points.sweep(); await points.sweep(); }
      finally { process.env.ENGAGEMENT_ENABLED = 'true'; delete process.env.ENGAGEMENT_CONSUMER_ENABLED; }
      assert.equal((await prisma.pointsAccount.findUniqueOrThrow({ where: { userId: good } })).reserved, 0n);
      assert.equal(await prisma.pointReservation.count({ where: { userId: bad, state: 'pending' } }), 50);
      await prisma.pointsAccount.update({ where: { userId: bad }, data: { balance: 1000n } });
      await points.sweep(); await points.sweep(); await peer.get(PointsService).sweep();
      assert.equal((await prisma.pointsAccount.findUniqueOrThrow({ where: { userId: bad } })).reserved, 0n);
      assert.equal(await prisma.pointReservation.count({ where: { userId: bad, state: 'released' } }), 50);
      assert.equal(await prisma.pointEntry.count({ where: { userId: { in: [bad, good] } } }), 2);
    });
    await check('权限：列级修改、额外权限与可转授权不能绕过流水保护，撤销后恢复', async () => {
      const runtime = process.env.DATABASE_URL;
      for (const privilege of ['UPDATE (delta)', 'REFERENCES', 'SELECT']) {
        process.env.DATABASE_URL = await instance.runtimeUrl(db);
        const user = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
        let unsafe;
        try {
          await instance.query(db, `GRANT ${privilege} ON \`${db}\`.point_entries TO ?@'%'${privilege === 'SELECT' ? ' WITH GRANT OPTION' : ''}`, [user]);
          unsafe = await open();
          await get('/engagement/summary', 0, unsafe).expect(503);
          await sign(ledgerKey(), undefined, unsafe).expect(503);
          await instance.query(db, `REVOKE ${privilege === 'SELECT' ? 'GRANT OPTION' : privilege} ON \`${db}\`.point_entries FROM ?@'%'`, [user]);
          await get('/engagement/summary', 0, unsafe).expect(200);
        } finally {
          await unsafe?.close(); process.env.DATABASE_URL = runtime;
        }
      }
      await get().expect(200);
    });
    await check('权限：含 @ 或引号的 MySQL 账号不能漏检授权，宽权拒绝且受限可用', async () => {
      const runtime = process.env.DATABASE_URL;
      for (const usernameSuffix of ['@fixture', "'fixture"]) for (const databaseWide of [true, false]) {
        process.env.DATABASE_URL = await instance.runtimeUrl(db, { databaseWide, usernameSuffix });
        let special;
        try {
          special = await open();
          await get('/engagement/summary', 0, special).expect(databaseWide ? 503 : 200);
          await sign(ledgerKey(), undefined, special).expect(databaseWide ? 503 : 200);
          const mutation = () => special.get(PrismaService).pointEntry.updateMany({ where: { id: '0'.repeat(32) }, data: { delta: 1n } });
          if (databaseWide) assert.equal((await mutation()).count, 0);
          else await assert.rejects(mutation());
        } finally { await special?.close(); process.env.DATABASE_URL = runtime; }
      }
    });
    await check('补偿：坏事件不饿死其他用户或额度回收，修复后按原身份补跑', async () => {
      const poisoned = ledgerId(), healthy = ledgerId();
      await prisma.engagementEvent.create({ data: { id: poisoned, userId: users[0], sourceId: ledgerId(), kind: 'import',
        rulesVersion: 'unknown', businessDay: dayDate(day), createdAt: new Date(now.getTime() - 360000),
        nextAttemptAt: new Date(0) } });
      await prisma.activityDay.upsert({ where: { userId_businessDay: { userId: users[1], businessDay: dayDate(day) } },
        create: { userId: users[1], businessDay: dayDate(day), rulesVersion: 'points-v1' }, update: {} });
      await prisma.engagementEvent.create({ data: { id: healthy, userId: users[1], sourceId: ledgerId(), kind: 'import',
        businessDay: dayDate(day), createdAt: now, nextAttemptAt: new Date(0) } });
      await points.sweep();
      const bad = await prisma.engagementEvent.findUniqueOrThrow({ where: { id: poisoned } });
      assert.equal(bad.processedAt, null); assert.ok(bad.nextAttemptAt > now);
      assert.ok(warnings.includes('ENGAGEMENT_EVENT_RETRY_PENDING reason=HTTP_503'));
      assert.ok(warnings.some(message => /^ENGAGEMENT_BACKLOG_OVER_5_MINUTES count=[1-9][0-9]* oldest_seconds=[0-9]+$/.test(message) &&
        BigInt(message.split('oldest_seconds=')[1]) >= 360n));
      assert.ok((await prisma.engagementEvent.findUniqueOrThrow({ where: { id: healthy } })).processedAt);
      assert.equal((await get('/engagement/summary', 1).expect(200)).body.data.account.balance, '20');
      await prisma.engagementEvent.update({ where: { id: poisoned }, data: { rulesVersion: 'points-v1', nextAttemptAt: new Date(0) } });
      await points.sweep();
      assert.ok((await prisma.engagementEvent.findUniqueOrThrow({ where: { id: poisoned } })).processedAt);
    });
    await check('活动：非 UTC 数据库会话仍以 UTC 立即排队，不延后八小时', async () => {
      await prisma.$transaction(async tx => {
        await app.get(SessionService).authorizeWrite(tx, identity);
        await tx.$executeRaw`SET time_zone = '+08:00'`;
        try {
          const sourceId = ledgerId();
          const instant = await databaseNow(tx);
          assert.ok(Math.abs(instant.getTime() - Date.now()) < 10000);
          await recordActivity(tx, users[0], sourceId, 'ledger');
          const row = await tx.engagementEvent.findUniqueOrThrow({ where: { userId_kind_sourceId: { userId: users[0], kind: 'ledger', sourceId } } });
          assert.equal(row.nextAttemptAt.getTime(), row.createdAt.getTime());
          assert.equal(row.businessDay.toISOString().slice(0, 10), businessDay(instant));
        } finally { await tx.$executeRaw`SET time_zone = '+00:00'`; }
      });
    });
    await check('额度：截止边界的结算与跨实例回收竞争只有一个终态', async () => {
      await peer.get(PointsService).sweep();
      const op = ledgerId(), before = await balance();
      const costs = await prisma.pointEntry.count({ where: { userId: users[0], reason: 'ai_cost' } });
      await points.reserveAnswer(identity, op);
      const expiry = new Date(Date.now() - 1000);
      await prisma.pointReservation.update({ where: { userId_operationId: { userId: users[0], operationId: op } }, data: { expiresAt: expiry } });
      // The accepted settlement instant is before the deadline; the other
      // instance's recovery observes database time after it. Both take user lock.
      clock = new Date(expiry.getTime() - 1);
      try {
        const [settlement] = await Promise.allSettled([
          prisma.$transaction(tx => points.settleAnswer(tx, identity, op)), peer.get(PointsService).sweep(),
        ]);
        const row = await prisma.pointReservation.findUniqueOrThrow({ where: { userId_operationId: { userId: users[0], operationId: op } } });
        assert.ok(['released', 'settled'].includes(row.state));
        assert.equal(settlement.status === 'fulfilled', row.state === 'settled');
        assert.equal((await balance()).reserved, '0');
        assert.equal((await balance()).balance, (BigInt(before.balance) - (row.state === 'settled' ? 20n : 0n)).toString());
        assert.equal(await prisma.pointEntry.count({ where: { userId: users[0], reason: 'ai_cost' } }), costs + (row.state === 'settled' ? 1 : 0));
      } finally { clock = undefined; }
    });
    await check('记账任务：按服务端业务日发分，两实例保存和原键重试只产生一次奖励', async () => {
      const userId = ledgerId(), token = randomBytes(32).toString('base64url');
      await prisma.user.create({ data: { id: userId, account: `record_${userId.slice(0, 12)}`, passwordHash: 'fixture' } });
      await prisma.authSession.create({ data: { id: ledgerId(), userId, tokenHash: sha256(token), securityVersion: 0,
        createdAt: now, lastUsedAt: now, expiresAt: new Date('2099-01-01Z') } });
      const headers = { Authorization: `Bearer ${token}` };
      const summary = async () => (await request(app.getHttpServer()).get('/engagement/summary').set(headers).expect(200)).body.data;
      const write = (target, operation, amount) => request(target.getHttpServer()).post('/ledger/entries').set(headers)
        .set('Idempotency-Key', operation).send({ amount, direction: 'expense', occurredOn: '2000-01-01' }).expect(201);
      process.env.ENGAGEMENT_RECORD_TASK_START_DAY = day;
      try {
        assert.equal((await summary()).recordTask.state, 'incomplete');
        await prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
          await recordActivity(tx, userId, ledgerId(), 'import');
        });
        assert.equal((await summary()).recordTask.state, 'incomplete');
        const key = ledgerKey();
        const [initial] = await Promise.all([write(app, key, '1.00'), write(peer, ledgerKey(), '2.00')]);
        assert.deepEqual((await write(peer, key, '1.00')).body.data, initial.body.data);
        assert.equal(await prisma.engagementEvent.count({ where: { userId, kind: 'record' } }), 1);
        assert.equal((await summary()).recordTask.state, 'pending');
        await Promise.all([points.sweep(), peer.get(PointsService).sweep()]);
        assert.equal((await summary()).recordTask.state, 'completed');
        const rewards = await prisma.pointEntry.findMany({ where: { userId } });
        assert.equal(rewards.length, 1);
        assert.equal(rewards[0].reason, 'record');
        assert.equal(rewards[0].delta, 20n);
        assert.equal(rewards[0].businessDay.toISOString().slice(0, 10), day);
        const page = (await request(app.getHttpServer()).get('/engagement/points/entries').set(headers).expect(200)).body.data;
        assert.equal(page.items[0].taskPurpose, 'record');
      } finally { delete process.env.ENGAGEMENT_RECORD_TASK_START_DAY; }
    });
    await check('授权：事务内禁用或撤销的会话不能消费或签到', async () => {
      await prisma.user.update({ where: { id: users[0] }, data: { enabled: false } });
      try {
        await get().expect(401); await sign().expect(401);
        await assert.rejects(points.reserveAnswer(identity, ledgerId()), error => error.getStatus() === 401);
      } finally { await prisma.user.update({ where: { id: users[0] }, data: { enabled: true } }); }
      await prisma.authSession.update({ where: { id: sessions[0] }, data: { revokedAt: new Date() } });
      await get().expect(401);
      await assert.rejects(points.reserveAnswer(identity, ledgerId()), error => error.getStatus() === 401);
    });
  } finally {
    await peer?.close(); await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
