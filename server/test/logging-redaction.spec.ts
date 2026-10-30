import { jest } from '@jest/globals';
import { Controller, Get, InternalServerErrorException, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { configureApp } from '../src/bootstrap.js';
import { redactSensitive } from '../src/common/logging/redact.js';

/**
 * spec_01 第 6.5 节：数据库 URL、账号、密码、邮箱不得以原文进入日志；
 * 原始驱动异常不得未经脱敏直接打印；验证须覆盖 URL 编码密码与错误链。
 */
describe('日志脱敏', () => {
  describe('redactSensitive', () => {
    it('连接串里的账号与 URL 编码密码被整体擦除', () => {
      const text = 'connect failed: mysql://app:pa%40ss@db.internal:3306/campus';
      const redacted = redactSensitive(text);

      expect(redacted).not.toContain('pa%40ss');
      expect(redacted).not.toContain('app:');
      expect(redacted).toContain('db.internal');
    });

    it('驱动风格的 "user \'x\'@\'host\'" 被擦除', () => {
      const redacted = redactSensitive("Access denied for user 'root'@'db.internal'");
      expect(redacted).not.toContain("'root'");
      expect(redacted).not.toContain('root@');
    });

    it('Prisma 风格的 credentials for 被擦除', () => {
      const redacted = redactSensitive(
        "Authentication failed: the provided database credentials for 'root' are not valid",
      );
      expect(redacted).not.toContain("'root'");
    });

    it('password=/pwd= 形式的键值被擦除', () => {
      const redacted = redactSensitive('dsn?user=app&password=s3cr3t&sslpassword=another');
      expect(redacted).not.toContain('s3cr3t');
      expect(redacted).not.toContain('another');
      expect(redacted).toContain('user=app');
    });

    it('shell 风格的引号密码被擦除', () => {
      const redacted = redactSensitive("connect failed password='Q5SYNTHMARKVALUE' retry");
      expect(redacted).not.toContain('Q5SYNTHMARKVALUE');
    });

    it('JSON 形式的密码被擦除', () => {
      const redacted = redactSensitive('payload {"user":"app","password":"Q5SYNTHMARKVALUE"}');
      expect(redacted).not.toContain('Q5SYNTHMARKVALUE');
      expect(redacted).toContain('user');
    });

    it('Bearer 令牌被擦除', () => {
      const redacted = redactSensitive('Authorization: Bearer Q5SYNTHMARKVALUE');
      expect(redacted).not.toContain('Q5SYNTHMARKVALUE');
    });

    it('Basic 凭据被擦除', () => {
      const redacted = redactSensitive('Authorization: Basic Q5SYNTHMARKVALUE');
      expect(redacted).not.toContain('Q5SYNTHMARKVALUE');
    });

    it('邮箱地址被擦除（server/AGENTS.md 第 4.2 节把邮箱列为敏感信息）', () => {
      const redacted = redactSensitive('owner 1943419230@qq.com reported');
      expect(redacted).not.toContain('1943419230@qq.com');
    });

    it('不误伤正常堆栈与模块路径', () => {
      const stack = 'at PrismaService.isReady (file:///D:/app/node_modules/@nestjs/core/x.js:12:5)';
      expect(redactSensitive(stack)).toBe(stack);
    });
  });

  describe('异常出口', () => {
    let app: INestApplication;
    let errorSpy: ReturnType<typeof jest.spyOn>;

    @Controller('__leak')
    class LeakController {
      @Get('wrapped')
      wrapped(): never {
        // 真实原因在被包装的下一层，且带 URL 编码密码
        const cause = new Error('connect ECONNREFUSED mysql://app:pa%40ss@db.internal:3306/campus');
        throw new Error('查询失败', { cause });
      }

      @Get('plain')
      plain(): never {
        throw new Error("Access denied for user 'root'@'db.internal'");
      }

      @Get('internal')
      internal(): never {
        // 非探针的 5xx：必须留下堆栈与 cause，而不是被当成预期失败压成一行
        throw new InternalServerErrorException('public failure', {
          cause: new Error("root cause password='Q5SYNTHMARKVALUE'"),
        });
      }
    }

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [LeakController],
      }).compile();

      app = moduleRef.createNestApplication();
      configureApp(app);
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    beforeEach(() => {
      errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    function loggedText(): string {
      return JSON.stringify(errorSpy.mock.calls);
    }

    it('错误链里的编码密码不落日志，但堆栈仍在（擦除而非丢弃）', async () => {
      await request(app.getHttpServer()).get('/__leak/wrapped').expect(500);

      expect(loggedText()).not.toContain('pa%40ss');
      expect(loggedText()).not.toContain('app:pa');
      // 堆栈必须保留，否则 500 无从排查
      expect(loggedText()).toContain('Caused by');
      expect(loggedText()).toContain('at ');
    });

    it('非探针 5xx 保留脱敏后的堆栈与 cause 链', async () => {
      const response = await request(app.getHttpServer()).get('/__leak/internal').expect(500);

      const logged = loggedText();
      expect(logged).toContain('Caused by');
      expect(logged).toContain('at ');
      expect(logged).not.toContain('Q5SYNTHMARKVALUE');
      expect(JSON.stringify(response.body)).not.toContain('public failure');
    });

    it('驱动风格的账号不落日志，响应体同样不含', async () => {
      const response = await request(app.getHttpServer()).get('/__leak/plain').expect(500);

      expect(loggedText()).not.toContain("'root'");
      expect(JSON.stringify(response.body)).not.toContain('root');
      expect(response.body).toEqual({
        error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' },
      });
    });
  });
});
