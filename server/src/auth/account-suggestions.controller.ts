import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { AccountSuggestionDto } from './account-suggestion.dto.js';
import { AccountSuggestionService } from './account-suggestions.service.js';
import {
  RegistrationGuard,
  type AuthHttpRequest,
} from './registration.controller.js';
import { Public } from './session.guard.js';

@Controller('auth')
export class AccountSuggestionController {
  constructor(
    private readonly suggestions: AccountSuggestionService,
    private readonly guard: RegistrationGuard,
  ) {}

  // 只返回随机候选，不回答“该账号是否已存在”，避免变成占用探测接口。
  @Post('account-suggestions')
  @Public()
  @HttpCode(200)
  async suggest(
    @Req() request: AuthHttpRequest,
    @Body() body: AccountSuggestionDto,
  ) {
    await this.guard.checkRequest(request, true);
    return this.suggestions.suggest(body.prefix ?? '');
  }
}
