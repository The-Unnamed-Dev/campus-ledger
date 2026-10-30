import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { configureApp } from '../src/bootstrap.js';
import { NotReadyException } from '../src/common/errors/not-ready.exception.js';

@Controller('__contract')
class ContractController {
  @Get('ok')
  ok(): { hello: string } {
    return { hello: 'world' };
  }

  @Get('empty')
  @HttpCode(204)
  empty(): void {
    // 无响应体场景
  }

  @Get('boom')
  boom(): never {
    throw new Error('内部细节：连接 db-secret-host 失败，账号 root');
  }

  @Get('teapot')
  @HttpCode(418)
  teapot(): never {
    throw new HttpException('我是茶壶', 418);
  }

  @Get('business-400')
  businessBadRequest(): never {
    throw new BadRequestException('金额超出本月预算');
  }

  @Get('structured-500')
  structuredServerError(): never {
    // 有人把内部信息包进结构化载荷，试图绕过 5xx 的统一处理
    throw new HttpException(
      {
        code: 'INTERNAL_ERROR',
        message: 'SELECT secret FROM private_table',
        details: { password: 'SYNTHETIC_PW_MARK' },
      },
      500,
    );
  }

  @Get('unavailable')
  unavailable(): never {
    // 非探针的 503：某个依赖不可用，但不能被归因成「数据库未就绪」
    throw new ServiceUnavailableException(
      { code: 'NOT_READY', message: '内部细节：db-secret-host 不可达' },
      { cause: new Error('upstream cache cluster unreachable') },
    );
  }

  @Get('not-ready')
  notReady(): never {
    throw new NotReadyException();
  }

  @Post('echo')
  @HttpCode(200)
  echo(@Body() body: unknown): unknown {
    return body;
  }
}

describe('统一响应与错误格式', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ContractController],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('成功响应包在 data 里', async () => {
    const response = await request(app.getHttpServer()).get('/__contract/ok').expect(200);
    expect(response.body).toEqual({ data: { hello: 'world' } });
  });

  it('204 不包装且无响应体', async () => {
    const response = await request(app.getHttpServer()).get('/__contract/empty').expect(204);
    expect(response.text).toBe('');
  });

  it('未预期异常返回 500 与 INTERNAL_ERROR，且不泄露内部细节', async () => {
    const response = await request(app.getHttpServer()).get('/__contract/boom').expect(500);

    expect(response.body).toEqual({
      error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' },
    });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('db-secret-host');
    expect(serialized).not.toContain('root');
    expect(serialized).not.toContain('at ');
  });

  it('路由不存在返回 404 与 NOT_FOUND', async () => {
    const response = await request(app.getHttpServer()).get('/__contract/nope').expect(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });

  it('未映射的 4xx 用 HTTP_ERROR 兜底，不冒充 500', async () => {
    const response = await request(app.getHttpServer()).get('/__contract/teapot').expect(418);
    expect(response.body.error).toMatchObject({ code: 'HTTP_ERROR', message: '我是茶壶' });
  });

  it('结构化 5xx 不能绕过安全边界', async () => {
    const response = await request(app.getHttpServer())
      .get('/__contract/structured-500')
      .expect(500);

    expect(response.body).toEqual({
      error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' },
    });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('SELECT');
    expect(serialized).not.toContain('SYNTHETIC_PW_MARK');
  });

  it('普通 503 不冒充「数据库未就绪」', async () => {
    const response = await request(app.getHttpServer())
      .get('/__contract/unavailable')
      .expect(503);

    // 只按状态码归类，会把「某个依赖挂了」误报成数据库问题，把排查方向带偏
    expect(response.body).toEqual({
      error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' },
    });
    expect(JSON.stringify(response.body)).not.toContain('db-secret-host');
    expect(JSON.stringify(response.body)).not.toContain('cache cluster');
  });

  it('就绪探针失败仍是 NOT_READY，且文案固定', async () => {
    const response = await request(app.getHttpServer()).get('/__contract/not-ready').expect(503);

    expect(response.body).toEqual({
      error: { code: 'NOT_READY', message: '数据库不可用，服务未就绪' },
    });
  });

  it('非法 JSON 返回稳定文案，不回显请求内容', async () => {
    const response = await request(app.getHttpServer())
      .post('/__contract/echo')
      .set('Content-Type', 'application/json')
      .send('{"a": MR9_SYNTHETIC_TOKEN}');

    expect(response.status).toBe(400);
    expect(response.body.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: '请求体不是合法的 JSON',
    });
    expect(JSON.stringify(response.body)).not.toContain('MR9_SYNTHETIC');
  });

  it('业务主动抛出的 400 保留原文案，不被改写成校验失败', async () => {
    const response = await request(app.getHttpServer())
      .get('/__contract/business-400')
      .expect(400);

    // 校验类 400 由 ValidationPipe 产出 VALIDATION_ERROR（见 validation.spec），
    // 这里的 400 是业务语义错误，文案不能被吞掉。
    expect(response.body.error).toEqual({ code: 'HTTP_ERROR', message: '金额超出本月预算' });
  });
});
