import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { AppModule } from '../src/app.module.js';
import { AuthProblem } from '../src/auth/auth-error.js';
import { AuthStore } from '../src/auth/auth-store.js';
import { SessionService } from '../src/auth/session.service.js';
import { configureApp } from '../src/bootstrap.js';

const admin = '1'.repeat(32);
const alice = '2'.repeat(32);
const bob = '3'.repeat(32);
const key = 'announcement-test-key-01';
const draft = { audience: 'all', title: 'Maintenance', body: 'Scheduled downtime' };
const tokens = new Map([admin, alice, bob].map((userId) => [userId, randomBytes(32).toString('base64url')]));
const bearer = (actor: string) => 'Bearer ' + tokens.get(actor);
type Row = {
  id: string; publisherId: string; targetId: string | null; targetAccount: string | null;
  keyHash: string; fingerprint: string; title: string; body: string; publishedAt: Date;
};
type Criteria = { id?: string; OR?: Array<{ targetId: string | null }> };

describe('announcement HTTP routes', () => {
  let app: INestApplication;
  let rows: Row[];
  let blocked: boolean;
  let failWrite: boolean;

  beforeAll(async () => {
    const visible = (row: Row, where: Criteria) =>
      (!where.id || row.id === where.id) &&
      (!where.OR || where.OR.some(({ targetId }) => (row.targetId ?? null) === targetId));
    const tx = {
      user: { findUnique: ({ where }: { where: { id?: string; account?: string } }) =>
        where.id ? { role: where.id === admin ? 'admin' : 'user' } : where.account === 'alice' ? { id: alice } : null },
      announcement: {
        findUnique: ({ where: { publisherId_keyHash: query } }: {
          where: { publisherId_keyHash: Pick<Row, 'publisherId' | 'keyHash'> };
        }) => rows.find((row) => row.publisherId === query.publisherId && row.keyHash === query.keyHash),
        create: ({ data }: { data: Omit<Row, 'publishedAt'> }) => {
          if (failWrite) throw new AuthProblem('SERVICE_UNAVAILABLE');
          const row = { ...data, publishedAt: new Date() };
          rows.push(row);
          const { id, title, body, publishedAt, publisherId, targetId, targetAccount } = row;
          return { id, title, body, publishedAt, publisherId, targetId: targetId ?? null, targetAccount };
        },
        findFirst: ({ where }: { where: Criteria }) => rows.find((row) => visible(row, where)),
        findMany: ({ where, select }: { where: { AND: Criteria[] }; select: Record<string, boolean> }) =>
          rows.filter((row) => visible(row, where.AND[0]!)).map((row) =>
            Object.fromEntries(Object.keys(select).map((field) => [field, row[field as keyof Row] ?? null]))),
      },
    };
    const authorize = () => { if (blocked) throw new AuthProblem('AUTHENTICATION_FAILED'); };
    const testing = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthStore).useValue({ transaction: (work: (client: typeof tx) => unknown) => work(tx) })
      .overrideProvider(SessionService).useValue({
        authenticate: (token: string) => {
          const actor = [...tokens].find(([, value]) => token === value);
          if (!actor) throw new AuthProblem('AUTHENTICATION_FAILED');
          return { userId: actor[0], sessionId: 'test' };
        },
        authorizeRead: authorize,
        authorizeWrite: authorize,
      }).compile();
    app = testing.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(() => { rows = []; blocked = false; failWrite = false; });

  const post = (actor: string, payload: object, requestKey = key) =>
    request(app.getHttpServer()).post('/admin/announcements')
      .set('Authorization', bearer(actor)).set('Idempotency-Key', requestKey).send(payload);
  const list = (actor: string, path = '/announcements') =>
    request(app.getHttpServer()).get(path).set('Authorization', bearer(actor));

  it('refuses anonymous or ordinary admin requests', async () => {
    // 管理页已迁移到独立前端（ADR-03）：这里不再断言 HTML，页面入口的
    // 跳转与 404 语义由 admin-console.spec.ts 覆盖。
    await request(app.getHttpServer()).get('/announcements').expect(401);
    await list(alice, '/admin/announcements').expect(403);
    await post(alice, draft).expect(403);
    blocked = true;
    await post(admin, draft).expect(401);
    expect(rows).toHaveLength(0);
  });

  it('retries failed publication with the same key, replays its receipt and rejects payload changes', async () => {
    failWrite = true;
    await post(admin, draft).expect(503);
    expect(rows).toHaveLength(0);
    failWrite = false;
    const first = await post(admin, draft).expect(201);
    const retry = await post(admin, draft).expect(201);
    await post(admin, { ...draft, title: 'Changed' }).expect(409);
    expect(retry.body).toEqual(first.body);
    expect(rows).toHaveLength(1);
    const history = await list(admin, '/admin/announcements').expect(200);
    expect(history.body.data.items).toEqual([first.body.data]);
  });

  it('isolates targeted content and prevents querying another account or using its cursor', async () => {
    await post(admin, draft).expect(201);
    const targeted = await post(admin, { ...draft, audience: 'account', account: 'alice', title: 'Private' },
      'announcement-test-key-02').expect(201);
    const recipient = await list(alice).expect(200);
    const other = await list(bob).expect(200);
    expect(recipient.body.data.items.map((item: Row) => item.title)).toEqual(['Maintenance', 'Private']);
    expect(other.body.data.items.map((item: Row) => item.title)).toEqual(['Maintenance']);
    expect(recipient.body.data.items[1]).not.toHaveProperty('targetAccount');
    await list(bob, '/announcements?account=alice').expect(400);
    await list(bob, '/announcements?before=' + targeted.body.data.id).expect(400);
  });

  it('returns only visible markers and a cursor, with session checks and no caching', async () => {
    const path = '/announcements/markers';
    await request(app.getHttpServer()).get(path).expect(401);
    expect((await list(alice, path).expect('Cache-Control', 'no-store').expect(200)).body.data)
      .toEqual({ items: [], nextBefore: null });
    const global = await post(admin, draft).expect(201);
    const personal = await post(admin, { ...draft, audience: 'account', account: 'alice' },
      'announcement-test-key-02').expect(201);
    expect((await list(alice, path).expect(200)).body.data).toEqual({
      items: [
        { id: global.body.data.id, publishedAt: global.body.data.publishedAt },
        { id: personal.body.data.id, publishedAt: personal.body.data.publishedAt },
      ],
      nextBefore: null,
    });
    expect((await list(bob, path).expect(200)).body.data).toEqual({
      items: [{ id: global.body.data.id, publishedAt: global.body.data.publishedAt }],
      nextBefore: null,
    });
    await list(bob, path + '?account=alice').expect(400);
    await list(bob, path + '?before=' + personal.body.data.id).expect(400);
    blocked = true;
    await list(alice, path).expect(401);
  });

  it('rejects mismatched audience, missing targets, blank content and extra fields', async () => {
    for (const input of [{ ...draft, account: 'alice' }, { ...draft, audience: 'account' },
      { ...draft, audience: 'account', account: 'unknown' }, { ...draft, title: ' ' },
      { ...draft, publisherId: admin }]) {
      await post(admin, input).expect(400);
    }
    expect(rows).toHaveLength(0);
  });
});
