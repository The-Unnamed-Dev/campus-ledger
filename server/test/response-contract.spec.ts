import { BadRequestException, Controller, Get, HttpCode, HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { configureApp } from '../src/bootstrap.js';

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

  it('业务主动抛出的 400 保留原文案，不被改写成校验失败', async () => {
    const response = await request(app.getHttpServer())
      .get('/__contract/business-400')
      .expect(400);

    // 校验类 400 由 ValidationPipe 产出 VALIDATION_ERROR（见 validation.spec），
    // 这里的 400 是业务语义错误，文案不能被吞掉。
    expect(response.body.error).toEqual({ code: 'HTTP_ERROR', message: '金额超出本月预算' });
  });
});
