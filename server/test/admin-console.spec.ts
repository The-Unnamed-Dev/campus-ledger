import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { configureApp } from '../src/bootstrap.js';

/**
 * `GET /admin` 的承载方式（ADR-03 §2.2）。
 *
 * 这些用例锁住三件事：
 * 1. 配了 ADMIN_CONSOLE_URL 就 302 跳过去；
 * 2. 没配就 404，且响应里不泄露任何部署信息；
 * 3. 无论哪种情况，server 都不再吐出管理页 HTML。
 *
 * 配置校验单独一组：非法取值必须在**启动阶段**失败，而不是等到第一次访问
 * 才发现跳到了错误的地方。
 */
const baseEnv = {
  NODE_ENV: 'test',
  PORT: '3001',
  DATABASE_URL: 'mysql://test_user:test_password@127.0.0.1:3306/campus_ledger_test',
} as NodeJS.ProcessEnv;

async function appWith(adminConsoleUrl: string | undefined): Promise<INestApplication> {
  const config = loadConfig({
    ...baseEnv,
    ...(adminConsoleUrl === undefined ? {} : { ADMIN_CONSOLE_URL: adminConsoleUrl }),
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .compile();
  const app = moduleRef.createNestApplication();
  app.useLogger(false);
  configureApp(app);
  await app.init();
  return app;
}

describe('GET /admin 的承载方式', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('配置了 ADMIN_CONSOLE_URL 时 302 跳转到该路径', async () => {
    app = await appWith('/admin-console/');
    const response = await request(app.getHttpServer()).get('/admin').expect(302);
    expect(response.headers['location']).toBe('/admin-console/');
  });

  it('未配置 ADMIN_CONSOLE_URL 时返回 404，且不泄露部署信息', async () => {
    app = await appWith(undefined);
    const response = await request(app.getHttpServer()).get('/admin').expect(404);
    expect(response.body).toEqual({
      error: { code: 'ADMIN_CONSOLE_UNAVAILABLE', message: '管理端未在本环境部署' },
    });
    const body = JSON.stringify(response.body);
    expect(body).not.toMatch(/admin\/index\.html|dist|nginx|\/var\/|https?:\/\//i);
  });

  it('两种情况下都不返回管理页 HTML', async () => {
    // 这是 issue 的验收要求：server/ 不再包含内联管理页。
    for (const url of [undefined, '/admin/']) {
      const instance = await appWith(url);
      try {
        const response = await request(instance.getHttpServer()).get('/admin');
        expect(response.headers['content-type'] ?? '').not.toMatch(/text\/html/);
        expect(String(response.text ?? '')).not.toMatch(/<form|<script|管理员登录/i);
      } finally {
        await instance.close();
      }
    }
  });

  it('跳转目标不会把请求带离同源', async () => {
    app = await appWith('/admin/');
    const response = await request(app.getHttpServer()).get('/admin').expect(302);
    const location = String(response.headers['location']);
    expect(location.startsWith('/')).toBe(true);
    expect(location.startsWith('//')).toBe(false);
  });

  it('未配置时普通用户也拿不到任何管理页线索', async () => {
    // /admin 是 @Public：匿名访问必须走同一条「未部署」路径，
    // 否则 401/403 的差异会暴露管理端是否存在。
    app = await appWith(undefined);
    const anonymous = await request(app.getHttpServer()).get('/admin').expect(404);
    const withBearer = await request(app.getHttpServer())
      .get('/admin')
      .set('Authorization', 'Bearer ' + 'a'.repeat(43))
      .expect(404);
    expect(anonymous.body).toEqual(withBearer.body);
  });
});

describe('ADMIN_CONSOLE_URL 配置校验', () => {
  const issuesOf = (value: string): readonly string[] => {
    try {
      loadConfig({ ...baseEnv, ADMIN_CONSOLE_URL: value });
    } catch (error: unknown) {
      return (error as { issues: readonly string[] }).issues;
    }
    throw new Error('预期配置校验失败，但通过了');
  };

  it('未设置时不产生配置项', () => {
    expect(loadConfig(baseEnv).adminConsoleUrl).toBeUndefined();
  });

  it('空串按未设置处理', () => {
    expect(loadConfig({ ...baseEnv, ADMIN_CONSOLE_URL: '' }).adminConsoleUrl).toBeUndefined();
  });

  it('同源绝对路径被接受', () => {
    expect(loadConfig({ ...baseEnv, ADMIN_CONSOLE_URL: '/admin/' }).adminConsoleUrl).toBe('/admin/');
    expect(loadConfig({ ...baseEnv, ADMIN_CONSOLE_URL: '/console' }).adminConsoleUrl).toBe('/console');
  });

  it('完整 URL 被拒绝：后端没有 CORS，跨源托管不可用', () => {
    expect(issuesOf('https://admin.example.invalid/')).toContainEqual(
      expect.stringContaining('同源绝对路径'),
    );
    expect(issuesOf('http://127.0.0.1:5173/')).toContainEqual(expect.stringContaining('同源绝对路径'));
  });

  it('协议相对地址 //host 被拒绝：浏览器会把它解析成跨源', () => {
    expect(issuesOf('//admin.example.invalid/')).toContainEqual(
      expect.stringContaining('同源绝对路径'),
    );
  });

  it('相对路径（不带前导 /）被拒绝', () => {
    expect(issuesOf('admin/')).toContainEqual(expect.stringContaining('同源绝对路径'));
  });

  it('含内部空白或控制字符被拒绝', () => {
    expect(issuesOf('/admin page')).toContainEqual(expect.stringContaining('空白或控制字符'));
    expect(issuesOf('/ad\u0000min')).toContainEqual(expect.stringContaining('空白或控制字符'));
  });

  it('非空配置的首尾空白和控制字符被拒绝', () => {
    for (const value of ['   ', '/admin/ ', '/admin/\n', ' /admin/']) {
      expect(issuesOf(value)).toContainEqual(expect.stringContaining('空白或控制字符'));
    }
  });

  it('拒绝浏览器会重新解释的路径分隔符', () => {
    expect(issuesOf(String.raw`/\admin.example.invalid/`))
      .toContainEqual(expect.stringContaining('同源绝对路径'));
  });

  it('拒绝规范化后指向入口自身的地址', () => {
    for (const value of ['/admin', '/ADMIN?entry=1', '/console/../admin']) {
      expect(issuesOf(value)).toContainEqual(expect.stringContaining('不得重定向到入口'));
    }
  });
});
