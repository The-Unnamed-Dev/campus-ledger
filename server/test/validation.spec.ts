import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Type } from 'class-transformer';
import {
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { configureApp } from '../src/bootstrap.js';

/**
 * 仅存在于测试代码里的探针 Controller 与 DTO：
 * 用来证明全局校验规则真的生效，同时不对生产应用暴露任何调试接口。
 */

class AddressDto {
  @IsString()
  @IsNotEmpty()
  city!: string;
}

class CreateProbeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  title!: string;

  @IsInt()
  @Min(1)
  amount!: number;

  @IsEmail()
  email!: string;

  @ValidateNested()
  @Type(() => AddressDto)
  profile!: AddressDto;
}

/** 参数（路径）校验 */
class ItemParamsDto {
  @Matches(/^\d+$/, { message: 'id 必须是数字' })
  id!: string;
}

/** 查询参数校验，并用 @Type 显式做字符串到数字的转换 */
class ListQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page!: number;
}

@Controller('__probe')
class ProbeController {
  @Post()
  create(@Body() dto: CreateProbeDto): { received: CreateProbeDto } {
    return { received: dto };
  }

  @Get('items/:id')
  item(@Param() params: ItemParamsDto, @Query() query: ListQueryDto): { id: string; page: number } {
    return { id: params.id, page: query.page };
  }
}

const validBody = {
  title: '午餐',
  amount: 15,
  email: 'student@example.com',
  profile: { city: '上海' },
};

describe('全局运行时校验', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  function post(body: unknown) {
    return request(app.getHttpServer()).post('/__probe').send(body as object);
  }

  function pathsOf(response: { body: { error: { details: { path: string }[] } } }): string[] {
    return response.body.error.details.map((item) => item.path);
  }

  it('合法输入通过', async () => {
    const response = await post(validBody).expect(201);
    expect(response.body).toEqual({ data: { received: validBody } });
  });

  it('缺必填字段被拒', async () => {
    const { title: _dropped, ...body } = validBody;
    const response = await post(body).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(pathsOf(response)).toContain('title');
  });

  it('格式非法被拒（email）', async () => {
    const response = await post({ ...validBody, email: 'not-an-email' }).expect(400);
    expect(pathsOf(response)).toContain('email');
  });

  it('类型不匹配被拒（amount 传字符串）', async () => {
    const response = await post({ ...validBody, amount: 'abc' }).expect(400);
    expect(pathsOf(response)).toContain('amount');
  });

  it('超长输入被拒（title 超过 20 字）', async () => {
    const response = await post({ ...validBody, title: 'x'.repeat(21) }).expect(400);
    expect(pathsOf(response)).toContain('title');
  });

  it('未知字段被拒而不是静默丢弃', async () => {
    const response = await post({ ...validBody, isAdmin: true }).expect(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(pathsOf(response)).toContain('isAdmin');
  });

  it('非法嵌套结构被拒，路径带层级', async () => {
    const response = await post({ ...validBody, profile: { city: '' } }).expect(400);
    expect(pathsOf(response)).toContain('profile.city');
  });

  it('校验失败只回字段名与约束名，不回显用户输入', async () => {
    const response = await post({ ...validBody, email: 'secret-value-not-an-email' }).expect(400);
    expect(JSON.stringify(response.body)).not.toContain('secret-value-not-an-email');
  });

  it('查询参数经 @Type 转换后通过校验（"2" → 2）', async () => {
    const response = await request(app.getHttpServer())
      .get('/__probe/items/7?page=2')
      .expect(200);

    expect(response.body).toEqual({ data: { id: '7', page: 2 } });
  });

  it('查询参数非法时被拒', async () => {
    const response = await request(app.getHttpServer())
      .get('/__probe/items/7?page=0')
      .expect(400);

    expect(pathsOf(response)).toContain('page');
  });

  it('路径参数非法时被拒', async () => {
    const response = await request(app.getHttpServer())
      .get('/__probe/items/abc?page=1')
      .expect(400);

    expect(pathsOf(response)).toContain('id');
  });
});
