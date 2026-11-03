import { Body, Controller, Get, Headers, Post, Query, Req, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { CategoriesService } from './categories.service.js';
import { CategoryQueryDto, CreateCategoryDto, categoryRequestKey } from './category.dto.js';

@Controller('categories')
export class CategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @Post()
  create(@Req() request: AuthenticatedRequest, @Body() input: CreateCategoryDto,
    @Headers('idempotency-key') key: unknown) {
    if (!request.identity) throw new ServiceUnavailableException();
    return this.categories.create(request.identity, input, categoryRequestKey(key));
  }

  @Get()
  list(@Req() request: AuthenticatedRequest, @Query() query: CategoryQueryDto) {
    if (!request.identity) throw new ServiceUnavailableException();
    return this.categories.list(request.identity, query);
  }
}
