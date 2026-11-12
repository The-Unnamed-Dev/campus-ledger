import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/bootstrap.js';
import { SessionService } from '../../src/auth/session.service.js';
import { UsersService } from '../../src/users/users.service.js';

describe('本人资料 HTTP 白名单与传输边界', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url'), key = randomBytes(24).toString('base64url');
  const who = { userId: 'trusted-user', sessionId: 'trusted-session' };
  const users = {
    get: jest.fn<UsersService['get']>(), patch: jest.fn<UsersService['patch']>(),
    upload: jest.fn<UsersService['upload']>(), avatar: jest.fn<UsersService['avatar']>(),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue({ authenticate: async () => who })
      .overrideProvider(UsersService).useValue(users).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());
  const patch = (body: object) => request(app.getHttpServer()).patch('/users/me')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body);

  it('可信身份、去空白、省略与显式清空，不回显原始输入', async () => {
    users.patch.mockResolvedValue({ saved: true, version: 1 });
    const response = await patch({ school: ' 同济大学 ', grade: null, version: 0 });
    expect(response.status).toBe(200); expect(response.headers['cache-control']).toBe('no-store');
    expect(users.patch).toHaveBeenCalledWith(who, key, { school: '同济大学', grade: null, version: 0 });
    await patch({ version: 1, grade: '一年级' });
    expect(users.patch.mock.calls[1]![2].school).toBeUndefined();
  });
  it.each(['userId', 'role', 'enabled', 'passwordHash', 'account', 'avatarId'])('拒绝越权字段 %s', async (field) => {
    const response = await patch({ version: 0, school: '正常', [field]: 'SYNTHETIC_PRIVATE_INPUT' });
    expect(response.status).toBe(400); expect(users.patch).not.toHaveBeenCalled();
    expect(JSON.stringify(response.body)).not.toContain('SYNTHETIC_PRIVATE_INPUT');
  });
  it.each([
    { version: 0, school: '学'.repeat(101) }, { version: 0, grade: '😀'.repeat(33) },
    { version: -1, school: '正常' }, { version: '0', school: '正常' },
    { version: 0, school: '中\u0000文' }, { version: 0, school: 42 },
    { version: 0, school: '\n学校' }, { version: 2147483647, school: '学校' },
  ])('非法类型/码点边界不进入业务层 %#', async (body) => {
    expect((await patch(body)).status).toBe(400); expect(users.patch).not.toHaveBeenCalled();
  });
  it('按 Unicode 码点允许边界值', async () => {
    users.patch.mockResolvedValue({ saved: true, version: 1 });
    expect((await patch({ version: 0, school: '😀'.repeat(100), grade: '😀'.repeat(32) })).status).toBe(200);
  });
  it.each(['禾', '😀'.repeat(20)])('允许昵称边界并去除首尾空白', async (nickname) => {
    users.patch.mockResolvedValue({ saved: true, version: 1 });
    const response = await patch({ version: 0, nickname: `\u3000${nickname} ` });
    expect(response.status).toBe(200);
    expect(users.patch).toHaveBeenCalledWith(who, key, { version: 0, nickname });
  });
  it.each(['', '\u3000 ', null, 20, {}, '😀'.repeat(21), '昵称\u0000', '\n昵称', '\uD800'])(
    '拒绝无效昵称且不回显原始值 %#', async (nickname) => {
      const response = await patch({ version: 0, nickname, school: '合法学校' });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: {
        code: 'VALIDATION_ERROR', message: '请求参数校验失败',
        details: [{ path: 'nickname', constraints: expect.any(Array) }],
      } });
      if (nickname === '' || nickname === '\u3000 ') {
        expect(response.body.error.details).toEqual([{ path: 'nickname', constraints: ['isNotEmpty'] }]);
      }
      expect(users.patch).not.toHaveBeenCalled();
    },
  );
  it('没有合法 Bearer 时拒绝读取，且没有缓存', async () => {
    const response = await request(app.getHttpServer()).get('/users/me');
    expect(response.status).toBe(401); expect(response.headers['cache-control']).toBe('no-store');
    expect(users.get).not.toHaveBeenCalled();
  });
  it('没有合法 Bearer 时不能保存昵称', async () => {
    const response = await request(app.getHttpServer()).patch('/users/me')
      .set('Idempotency-Key', key).send({ version: 0, nickname: '禾' });
    expect(response.status).toBe(401);
    expect(users.patch).not.toHaveBeenCalled();
  });
  it('头像是受保护二进制 PNG，不进入 JSON 包装', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex'); users.avatar.mockResolvedValue(png);
    const response = await request(app.getHttpServer()).get('/users/me/avatar')
      .set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200); expect(response.headers['content-type']).toMatch(/^image\/png/);
    expect(response.body).toEqual(png); expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
  it('拒绝路径式资源定位和非图片 MIME', async () => {
    const invalid = await request(app.getHttpServer()).get('/users/me/avatar/%2e%2e%2fsecret')
      .set('Authorization', `Bearer ${token}`);
    expect(invalid.status).toBe(400); expect(users.avatar).not.toHaveBeenCalled();
    const upload = await request(app.getHttpServer()).put('/users/me/avatar').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).set('X-Profile-Version', '0').set('Content-Type', 'text/plain').send('image');
    expect(upload.status).toBe(400); expect(users.upload).not.toHaveBeenCalled();
  });
  it('缺少请求标识或非法版本时不进入上传处理', async () => {
    const response = await request(app.getHttpServer()).put('/users/me/avatar').set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'image/png').set('X-Profile-Version', '0').send(Buffer.from('image'));
    expect(response.status).toBe(400); expect(users.upload).not.toHaveBeenCalled();
  });
  it('超过流上限返回安全错误，业务层不会收到截断文件', async () => {
    const response = await request(app.getHttpServer()).put('/users/me/avatar').set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'image/png').set('X-Profile-Version', '0').set('Idempotency-Key', key).send(Buffer.alloc(2097153));
    expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(users.upload).not.toHaveBeenCalled();
  });
  it.each(['__proto__', 'constructor', 'prototype'])('转换前拒绝原型相关字段 %s', async (field) => {
    const response = await request(app.getHttpServer()).patch('/users/me').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).set('Content-Type', 'application/json')
      .send(`{"version":0,"school":"学校","${field}":{"role":"admin"}}`);
    expect(response.status).toBe(400); expect(users.patch).not.toHaveBeenCalled();
  });
});
