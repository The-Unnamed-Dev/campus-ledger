import { BadRequestException, Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query, Req, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { CategoriesService } from './categories.service.js';
import { CategoryQueryDto, CreateCategoryDto, categoryId, categoryRequestKey, parseCategoryUpdate } from './category.dto.js';

@Controller('categories')
export class CategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @Post()
  create(@Req() request: AuthenticatedRequest, @Body() input: CreateCategoryDto,
    @Query() query: Record<string, unknown>, @Headers('idempotency-key') key: unknown) {
    if (!request.identity) throw new ServiceUnavailableException();
    if (Object.keys(query).length > 0) {
      throw new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '创建分类不接受查询参数' });
    }
    return this.categories.create(request.identity, input, categoryRequestKey(key));
  }

  @Get()
  list(@Req() request: AuthenticatedRequest, @Query() query: CategoryQueryDto) {
    if (!request.identity) throw new ServiceUnavailableException();
    return this.categories.list(request.identity, query);
  }

  @Patch(':id')
  update(@Req() request: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown,
    @Query() query: Record<string, unknown>, @Headers('idempotency-key') key: unknown) {
    if (!request.identity) throw new ServiceUnavailableException();
    if (Object.keys(query).length > 0) {
      throw new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '编辑分类不接受查询参数' });
    }
    return this.categories.update(request.identity, categoryId(id), parseCategoryUpdate(body), categoryRequestKey(key));
  }

  @Delete(':id')
  delete(@Req() request: AuthenticatedRequest, @Param('id') id: string, @Query() query: Record<string, unknown>,
    @Headers('idempotency-key') key: unknown, @Headers('content-length') length: unknown,
    @Headers('transfer-encoding') transfer: unknown) {
    if (!request.identity) throw new ServiceUnavailableException();
    if (Object.keys(query).length > 0 || (length !== undefined && length !== '0') || transfer !== undefined) {
      throw new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '删除分类不接受查询参数或请求体' });
    }
    return this.categories.delete(request.identity, categoryId(id), categoryRequestKey(key));
  }
}
