import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { type INestApplication, ServiceUnavailableException, ConflictException } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/bootstrap.js';
import { AUTH_CONFIG } from '../../src/auth/auth-config.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { CategoriesService } from '../../src/categories/categories.service.js';
import { CATEGORY_ICONS, categoryRequestKey, normalizeName, validName } from '../../src/categories/category.dto.js';

describe('本人分类 HTTP 契约', () => {
  let app: INestApplication;
  const identity = { userId: 'trusted-user', sessionId: 'trusted-session' };
  const token = randomBytes(32).toString('base64url');
  const sessions = { authenticate: jest.fn<SessionService['authenticate']>().mockResolvedValue(identity) };
  const item = { id: 'a'.repeat(32), name: '餐饮', icon: 'food' as const, direction: 'expense' as const,
    isPreset: false,
    createdAt: '2026-11-03T00:00:00.000Z', updatedAt: '2026-11-03T00:00:00.000Z' };
  const categories = {
    create: jest.fn<CategoriesService['create']>().mockResolvedValue(item),
    list: jest.fn<CategoriesService['list']>().mockResolvedValue([item]),
    update: jest.fn<CategoriesService['update']>().mockResolvedValue(item),
    delete: jest.fn<CategoriesService['delete']>().mockResolvedValue({ id: item.id, deleted: true }),
  };
  const body = { name: '餐饮', icon: 'food', direction: 'expense' };
  const post = (input: unknown = body, key: string = 'k'.repeat(32)) => request(app.getHttpServer())
    .post('/categories').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(input as object);
  const get = (query = '') => request(app.getHttpServer()).get(`/categories${query}`).set('Authorization', `Bearer ${token}`);
  const mutation = (method: 'patch' | 'delete', suffix = item.id, key = 'k'.repeat(32)) =>
    request(app.getHttpServer())[method](`/categories/${suffix}`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key);
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', activeKeyId: 'v1', keys: new Map() })
      .overrideProvider(SessionService).useValue(sessions).overrideProvider(CategoriesService).useValue(categories).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('创建返回统一 201，规范化名称且只传递可信身份', async () => {
    const response = await post({ ...body, name: '  Cafe\u0301  ' });
    expect(response.status).toBe(201); expect(response.body).toEqual({ data: item });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(categories.create).toHaveBeenCalledWith(identity, { ...body, name: 'Café' }, 'k'.repeat(32));
  });
  it('查询传递方向过滤，空集合仍按统一响应返回', async () => {
    expect((await get('?direction=income')).body).toEqual({ data: [item] });
    expect(categories.list).toHaveBeenCalledWith(identity, { direction: 'income' });
    categories.list.mockResolvedValueOnce([]);
    const empty = await get(); expect(empty.status).toBe(200); expect(empty.body).toEqual({ data: [] });
  });
  it.each([
    {}, { ...body, name: '' }, { ...body, name: '   ' }, { ...body, name: '字'.repeat(33) },
    { ...body, name: 'x\n' }, { ...body, name: '\u0000' }, { ...body, name: '\ud800' },
    { ...body, name: 12 }, { ...body, name: null }, { ...body, name: ['餐饮'] },
    { ...body, icon: 'unknown' }, { ...body, icon: null }, { ...body, icon: ['food'] },
    { ...body, direction: 'EXPENSE' }, { ...body, direction: '支出' }, { ...body, direction: 0 },
    { ...body, userId: 'victim' }, { ...body, ownerId: 'victim' }, { ...body, id: 'chosen' },
    { ...body, createdAt: '2020-01-01' }, [], [body], 'scalar',
  ])('非法载荷拒绝且不进入分类服务：%j', async (input) => {
    const response = await post(input);
    expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(categories.create).not.toHaveBeenCalled();
  });
  it('32 个四字节字符有效，全部图标键均可通过运行时校验', async () => {
    for (const icon of CATEGORY_ICONS) expect((await post({ ...body, name: '🍀'.repeat(32), icon })).status).toBe(201);
    expect((await post({ ...body, name: '🍀'.repeat(33) })).status).toBe(400);
  });
  it.each(['?userId=victim', '?ownerId=victim', '?direction=', '?direction=all', '?direction=income&direction=expense'])(
  '非法查询拒绝：%s', async (query) => {
    const response = await get(query); expect(response.status).toBe(400); expect(categories.list).not.toHaveBeenCalled();
  });
  it.each(['?userId=victim', '?ownerId=victim', '?userId=', '?direction=income', '?unexpected=value'])(
  '创建时拒绝查询参数且不进入分类服务：%s', async (query) => {
    const response = await request(app.getHttpServer()).post(`/categories${query}`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'k'.repeat(32)).send(body);
    expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(categories.create).not.toHaveBeenCalled();
  });
  it('缺失、短、超长及重复请求头拒绝', async () => {
    for (const key of ['', 'x'.repeat(31), 'x'.repeat(129), 'x'.repeat(32) + ', ' + 'y'.repeat(32)]) {
      expect((await post(body, key)).status).toBe(400);
    }
    const absent = await request(app.getHttpServer()).post('/categories').set('Authorization', `Bearer ${token}`).send(body);
    expect(absent.status).toBe(400); expect(categories.create).not.toHaveBeenCalled();
    expect(() => categoryRequestKey('x'.repeat(32) + '\n')).toThrow();
  });
  it('缺失/已撤销凭据不调用分类服务，鉴权故障返回 503', async () => {
    for (const method of ['get', 'post'] as const) {
      expect((await request(app.getHttpServer())[method]('/categories')).status).toBe(401);
    }
    sessions.authenticate.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    expect((await post()).status).toBe(401);
    sessions.authenticate.mockRejectedValueOnce(new AuthProblem('SERVICE_UNAVAILABLE'));
    expect((await get()).status).toBe(503);
    expect(categories.create).not.toHaveBeenCalled(); expect(categories.list).not.toHaveBeenCalled();
  });
  it('冲突语义保留，数据库故障不泄露内部信息', async () => {
    categories.create.mockRejectedValueOnce(new ConflictException({ code: 'CATEGORY_NAME_CONFLICT', message: '该收支类型下已存在同名分类' }));
    const duplicate = await post(); expect(duplicate.status).toBe(409); expect(duplicate.body.error.code).toBe('CATEGORY_NAME_CONFLICT');
    categories.create.mockRejectedValueOnce(new ConflictException({ code: 'IDEMPOTENCY_CONFLICT', message: '请求标识与原操作不一致' }));
    expect((await post()).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    categories.list.mockRejectedValueOnce(new ServiceUnavailableException('private database detail'));
    const failed = await get(); expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } });
  });
  it('名称规范化不折叠大小写、重音或内部空格', () => {
    expect(normalizeName(' Food ')).toBe('Food'); expect(normalizeName('food')).toBe('food');
    expect(normalizeName('a  b')).toBe('a  b'); expect(normalizeName('é')).not.toBe(normalizeName('e'));
    expect(validName(normalizeName(' \n'))).toBe(false);
  });

  it('编辑和删除使用可信身份、目标标识和原请求键', async () => {
    const edited = await mutation('patch').send({ name: '  Cafe\u0301  ' });
    expect(edited.status).toBe(200); expect(edited.body).toEqual({ data: item });
    expect(categories.update).toHaveBeenCalledWith(identity, item.id, { name: 'Café' }, 'k'.repeat(32));
    expect((await mutation('patch').send({ icon: 'shopping' })).status).toBe(200);
    expect(categories.update).toHaveBeenLastCalledWith(identity, item.id, { icon: 'shopping' }, 'k'.repeat(32));
    const deleted = await mutation('delete');
    expect(deleted.status).toBe(200); expect(deleted.body).toEqual({ data: { id: item.id, deleted: true } });
    expect(categories.delete).toHaveBeenCalledWith(identity, item.id, 'k'.repeat(32));
  });

  it('预置分类编辑和删除均保留约定的冲突错误码', async () => {
    const payload = { code: 'CATEGORY_PRESET', message: '预置分类不能删除或修改' };
    categories.update.mockRejectedValueOnce(new ConflictException(payload));
    const edited = await mutation('patch').send({ name: '改名' });
    expect(edited.status).toBe(409);
    expect(edited.body.error).toEqual(payload);
    categories.delete.mockRejectedValueOnce(new ConflictException(payload));
    const deleted = await mutation('delete');
    expect(deleted.status).toBe(409);
    expect(deleted.body.error).toEqual(payload);
  });

  it.each([
    {}, [], [{ name: '分类' }], { name: null }, { name: 2 }, { name: ' ' }, { name: '字'.repeat(33) },
    { name: '\ud800' }, { name: 'x\n' }, { icon: null }, { icon: ['food'] }, { icon: 'unknown' },
    { name: '分类', direction: 'income' }, { icon: 'food', userId: 'another' }, { icon: 'food', id: item.id },
  ])('拒绝非法编辑载荷 %j', async (input) => {
    const response = await mutation('patch').send(input);
    expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(categories.update).not.toHaveBeenCalled();
  });

  it('拒绝未授权请求、非法路径、查询、请求键和删除请求体', async () => {
    for (const method of ['patch', 'delete'] as const) {
      expect((await request(app.getHttpServer())[method](`/categories/${item.id}`)).status).toBe(401);
      for (const response of [
        await mutation(method, 'invalid'),
        await mutation(method, 'a'.repeat(31) + '%0A'),
        await mutation(method, item.id + '?unknown='),
        await mutation(method, item.id, 'x'),
      ]) {
        expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
      }
    }
    const forgedField = await mutation('patch').type('json').send('{"name":"分类","__proto__":{}}');
    expect(forgedField.status).toBe(400); expect(forgedField.body.error.code).toBe('VALIDATION_ERROR');
    for (const response of [await mutation('delete').send({}), await mutation('delete').type('text').send('extra')]) {
      expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(categories.update).not.toHaveBeenCalled(); expect(categories.delete).not.toHaveBeenCalled();
  });
});
