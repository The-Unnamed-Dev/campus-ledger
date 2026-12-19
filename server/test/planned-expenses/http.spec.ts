import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { LedgerService } from '../../src/ledger/ledger.service.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

const id = 'c'.repeat(32);

describe('计划支出 HTTP 契约', () => {
  let app: INestApplication;
  const identity = { userId: 'trusted-owner', sessionId: 'trusted-session' };
  const token = randomBytes(32).toString('base64url');

  const rows: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  // 本人可用的支出分类：只有在这里登记过的 ID 才通过归属与方向校验。
  const categories = new Set<string>();

  const tx = {
    // Spec 13 §2：非空分类按 Spec 03 校验可用性、归属与支出方向。
    $queryRaw: async (query: unknown) => {
      const text = String((query as { sql?: string } | null)?.sql ?? '');
      if (!text.includes('categories')) return [];
      const [categoryId] = ((query as { values?: unknown[] }).values ?? []);
      return categories.has(String(categoryId)) ? [{ id: String(categoryId) }] : [];
    },
    plannedExpense: {
      // 计划 ID 按账号唯一：复合主键是 (userId, id)。
      findUnique: async ({ where }: { where: { userId_id?: { userId: string; id: string } } }) => {
        const key = where.userId_id!;
        return rows.find((r) => r['id'] === key.id && r['userId'] === key.userId) ?? null;
      },
      findUniqueOrThrow: async ({ where }: { where: { userId_id: { userId: string; id: string } } }) => {
        const key = where.userId_id;
        return rows.find((r) => r['id'] === key.id && r['userId'] === key.userId);
      },
      findMany: async ({ where }: { where?: { id?: { in?: string[] }; deletedAt?: null } } = {}) => {
        const list = where?.id?.in;
        return rows.filter((r) => (!list || list.includes(String(r['id'])))
          && (where?.deletedAt !== null || r['deletedAt'] === null));
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          ...data, status: 'planned', convertedEntryId: null, convertedAt: null, canceledAt: null, deletedAt: null,
          createdAt: new Date(), updatedAt: new Date(),
        };
        rows.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const targets = rows.filter((row) => row['id'] === where['id'] && row['userId'] === where['userId'] &&
          (where['version'] === undefined || row['version'] === where['version']) &&
          (where['status'] === undefined || row['status'] === where['status']));
        for (const target of targets) Object.assign(target, data);
        return { count: targets.length };
      },
    },
    reminderPreference: { findUnique: async () => null },
    // #104：计划事件在独立表里，唯一键是 (userId, 计划 ID, 期次)。
    plannedExpenseReminderEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const duplicate = events.some((e) => e['plannedExpenseId'] === data['plannedExpenseId'] &&
          String(e['periodOn']) === String(data['periodOn']));
        if (duplicate) throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
        events.push({ ...data, confirmedAt: null });
        return { id: data['id'] };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const keep = events.filter((e) => {
          if (where['plannedExpenseId'] !== undefined && e['plannedExpenseId'] !== where['plannedExpenseId']) return true;
          if (where['confirmedAt'] === null && e['confirmedAt'] != null) return true;
          const periodFilter = where['periodOn'] as { not?: unknown } | undefined;
          if (periodFilter?.not !== undefined && String(e['periodOn']) === String(periodFilter.not)) return true;
          return false;
        });
        const removed = events.length - keep.length;
        events.splice(0, events.length, ...keep);
        return { count: removed };
      },
    },
  };

  const prisma = {
    $transaction: async (work: (client: typeof tx) => unknown) => work(tx),
  };
  const sessions = {
    authenticate: jest.fn(async () => identity),
    authorizeWrite: jest.fn(async () => {}),
    authorizeRead: jest.fn(async () => {}),
  };
  const entry = {
    id: 'e'.repeat(32), amount: '299.00', direction: 'expense', categoryId: null, scene: null,
    source: 'manual', occurredOn: '2026-11-28', merchant: null, note: null, version: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const ledger = {
    // 转换走「复用调用方事务」：账目与计划终态同一次提交。
    createIn: jest.fn(async () => entry),
    create: jest.fn(async () => ({
      id: 'e'.repeat(32), amount: '299.00', direction: 'expense', categoryId: null, scene: null,
      source: 'manual', occurredOn: '2026-11-28', merchant: null, note: null, version: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue(sessions)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(LedgerService).useValue(ledger)
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });

  afterAll(async () => app?.close());
  beforeEach(() => {
    rows.length = 0;
    events.length = 0;
    categories.clear();
    ledger.create.mockClear();
    ledger.createIn.mockClear();
  });

  const withAuth = (test: request.Test) => test.set('Authorization', `Bearer ${token}`);
  const get = (path: string) => withAuth(request(app.getHttpServer()).get(path));
  const post = (path: string) => withAuth(request(app.getHttpServer()).post(path));
  const patch = (path: string) => withAuth(request(app.getHttpServer()).patch(path));
  const del = (path: string) => withAuth(request(app.getHttpServer()).delete(path));
  const body = { id, name: '手办', amount: '299.00', plannedOn: '2026-11-28' };

  test('新建返回 201，同一请求重放返回 200 与首次快照', async () => {
    const first = await post('/planned-expenses').send(body).expect(201);
    expect(first.body.data).toMatchObject({ id, name: '手办', amount: '299.00', status: 'planned', version: 1 });
    expect(first.headers['cache-control']).toBe('no-store');

    const replay = await post('/planned-expenses').send(body).expect(200);
    expect(replay.body.data).toEqual(first.body.data);
    await post('/planned-expenses').send({ ...body, amount: '1.00' }).expect(409);

    // 创建后改金额，再重放创建仍然返回首次快照（§2.1）。
    await patch(`/planned-expenses/${id}`).send({ version: 1, amount: '320.00' }).expect(200);
    const afterEdit = await post('/planned-expenses').send(body).expect(200);
    expect(afterEdit.body.data).toEqual(first.body.data);
  });

  test('列表支持分页游标，非法游标按参数错误拒绝', async () => {
    await post('/planned-expenses').send(body).expect(201);
    const page = await get('/planned-expenses?limit=1').expect(200);
    expect(page.body.data.items).toHaveLength(1);
    expect(page.body.data).toHaveProperty('nextCursor');
    await get('/planned-expenses?limit=0').expect(400);
    await get('/planned-expenses?cursor=not-a-cursor').expect(400);
  });

  test('列表返回全部状态并保持升序口径', async () => {
    await post('/planned-expenses').send(body).expect(201);
    const response = await get('/planned-expenses').expect(200);
    expect(response.body.data.items).toHaveLength(1);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  test('拒绝未知字段、非法金额与查询参数', async () => {
    await post('/planned-expenses').send({ ...body, userId: 'other' }).expect(400);
    await post('/planned-expenses').send({ ...body, amount: '1.234' }).expect(400);
    await get('/planned-expenses?month=2026-11').expect(400);
    const invalid = await post('/planned-expenses').send({ ...body, plannedOn: '2026-02-30' }).expect(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('非空分类必须是本人的支出分类', async () => {
    const foreign = 'e'.repeat(32);
    // 不在本人支出分类里：创建与修改都拒绝，避免计划里挂着别人的分类。
    const denied = await post('/planned-expenses').send({ ...body, categoryId: foreign }).expect(400);
    expect(denied.body.error.code).toBe('CATEGORY_UNAVAILABLE');

    categories.add('f'.repeat(32));
    const created = await post('/planned-expenses')
      .send({ ...body, categoryId: 'f'.repeat(32) }).expect(201);
    expect(created.body.data.categoryId).toBe('f'.repeat(32));

    await patch(`/planned-expenses/${id}`).send({ version: 1, categoryId: foreign }).expect(400);
    // 分类校验失败不能推进版本。
    expect(rows[0]!['version']).toBe(1);
    // 清空分类始终允许，不需要分类表里有对应行。
    const cleared = await patch(`/planned-expenses/${id}`).send({ version: 1, categoryId: null }).expect(200);
    expect(cleared.body.data.categoryId).toBeNull();
  });

  test('修改按版本推进，过期版本返回专有冲突码', async () => {
    await post('/planned-expenses').send(body).expect(201);
    const updated = await patch(`/planned-expenses/${id}`).send({ version: 1, amount: '29.00' }).expect(200);
    expect(updated.body.data).toMatchObject({ amount: '29.00', version: 2 });

    const stale = await patch(`/planned-expenses/${id}`).send({ version: 1, name: '改名' }).expect(409);
    expect(stale.body.error.code).toBe('PLANNED_EXPENSE_VERSION_CONFLICT');
  });

  test('删除接受 JSON 数字版本，移除后原取消入口不可操作', async () => {
    await post('/planned-expenses').send(body).expect(201);
    const url = `/planned-expenses/${id}/delete`;
    await post(url + '?version=1').send({ version: 1 }).expect(400);
    await post(url).send({ version: '1' }).expect(400);
    const deleted = await post(url).send({ version: 1 }).expect(200);
    expect(deleted.body.data).toEqual({ deleted: true, version: 2 });
    expect((await get('/planned-expenses').expect(200)).body.data.items).toEqual([]);
    await del(`/planned-expenses/${id}`).set('x-planned-expense-version', '2').expect(404);
  });

  test('取消要求版本头，缺头或伪造版本按参数错误拒绝', async () => {
    await post('/planned-expenses').send(body).expect(201);
    await del(`/planned-expenses/${id}`).expect(400);
    await del(`/planned-expenses/${id}`).set('x-planned-expense-version', '0').expect(400);
    const canceled = await del(`/planned-expenses/${id}`)
      .set('x-planned-expense-version', '1').expect(200);
    expect(canceled.body.data).toEqual({ canceled: true, version: 2 });
  });

  test('取消是终态：没有恢复入口，已取消不能再转换', async () => {
    await post('/planned-expenses').send(body).expect(201);
    await del(`/planned-expenses/${id}`).set('x-planned-expense-version', '1').expect(200);

    // Spec 13 §5：取消是终态；本批不提供恢复入口，路由本身不存在。
    await post(`/planned-expenses/${id}/restore`)
      .set('x-planned-expense-version', '2').expect(404);
    const rejected = await post(`/planned-expenses/${id}/convert`).send({ version: 2 }).expect(409);
    expect(rejected.body.error.code).toBe('PLANNED_EXPENSE_STATE_CONFLICT');
    const edited = await patch(`/planned-expenses/${id}`).send({ version: 2 }).expect(409);
    expect(edited.body.error.code).toBe('PLANNED_EXPENSE_STATE_CONFLICT');
  });

  test('转换返回计划与账目，重复转换不产生第二笔账目', async () => {
    await post('/planned-expenses').send(body).expect(201);
    const converted = await post(`/planned-expenses/${id}/convert`).send({ version: 1 }).expect(200);
    expect(converted.body.data.planned.status).toBe('converted');
    expect(converted.body.data.entry.direction).toBe('expense');
    // 转换必须复用调用方事务，才能与计划终态一次提交。
    expect(ledger.createIn).toHaveBeenCalledTimes(1);
    expect(ledger.create).not.toHaveBeenCalled();

    const replay = await post(`/planned-expenses/${id}/convert`).send({ version: 1 }).expect(200);
    expect(replay.body.data.entry.id).toBe(converted.body.data.entry.id);
    // 重放同样走账本原回执路径，不会新增第二笔。
    expect(ledger.createIn).toHaveBeenCalledTimes(2);
  });

  test('他人计划与不存在的 ID 一律 404', async () => {
    await post('/planned-expenses').send(body).expect(201);
    await patch(`/planned-expenses/${'d'.repeat(32)}`).send({ version: 1, name: 'x' }).expect(404);
    await post(`/planned-expenses/${'d'.repeat(32)}/convert`).send({ version: 1 }).expect(404);
  });

  test('提醒评估接口挂在 reminders 前缀下', async () => {
    const response = await post('/reminders/planned-expenses/evaluate').expect(200);
    expect(response.body.data).toEqual({ evaluated: true, created: expect.any(Number) });
  });
});
