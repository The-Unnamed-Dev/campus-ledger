import { jest } from '@jest/globals';
import {
  Controller,
  Get,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { configureApp } from '../src/bootstrap.js';
import { redactSensitive } from '../src/common/logging/redact.js';
import { NotReadyException } from '../src/common/errors/not-ready.exception.js';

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

    it('JSON 转义引号不会截断脱敏（password / token / secret）', () => {
      // JSON.stringify 会把值里的 " 转成 \"：[^"]* 只能匹配到 \" 之前，
      // 秘密的尾部会漏在日志里。三种键都要覆盖。
      for (const key of ['password', 'token', 'secret']) {
        const payload = JSON.stringify({ [key]: `prefix"MR9ESCAPEDSECRETVALUE` });
        const redacted = redactSensitive(payload);
        expect(redacted).not.toContain('MR9ESCAPEDSECRETVALUE');
      }
    });

    it('反斜杠 + 引号（\\"）同样被整体擦除', () => {
      const payload = JSON.stringify({ password: `a\\"MR9ESCAPEDSECRETVALUE` });
      expect(redactSensitive(payload)).not.toContain('MR9ESCAPEDSECRETVALUE');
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

      @Get('dependency-503')
      dependencyDown(): never {
        // 普通 503：依赖挂了，不是数据库未就绪，诊断链不能丢
        throw new ServiceUnavailableException('synthetic dependency unavailable', {
          cause: new Error('MR9DEPENDENCYCAUSE cache cluster unreachable'),
        });
      }

      @Get('probe-503')
      probeDown(): never {
        throw new NotReadyException();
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

    it('普通 503 保留脱敏诊断链，不压成一行探针日志', async () => {
      const response = await request(app.getHttpServer())
        .get('/__leak/dependency-503')
        .expect(503);

      const logged = loggedText();
      expect(logged).toContain('Caused by');
      expect(logged).toContain('at ');
      expect(logged).toContain('MR9DEPENDENCYCAUSE');
      expect(response.body).toEqual({
        error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' },
      });
    });

    it('就绪探针失败只记一行，不写错误级日志与堆栈', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const response = await request(app.getHttpServer()).get('/__leak/probe-503').expect(503);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(response.body).toEqual({
        error: { code: 'NOT_READY', message: '数据库不可用，服务未就绪' },
      });
      warnSpy.mockRestore();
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
