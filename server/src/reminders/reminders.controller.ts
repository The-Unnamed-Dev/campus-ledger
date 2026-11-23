import { Body, Controller, Get, Param, Put, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import {
  readConfirmation, readDeferralDay, readPreferences, readReminderGroup,
} from './reminder-input.js';
import { RemindersService } from './reminders.service.js';

function identityOf(request: AuthenticatedRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  return request.identity;
}

@Controller('reminders')
export class RemindersController {
  constructor(private readonly reminders: RemindersService) {}

  @Get('preferences')
  preferences(@Req() request: AuthenticatedRequest) {
    return this.reminders.preferences(identityOf(request));
  }

  @Put('preferences')
  savePreferences(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.reminders.savePreferences(identityOf(request), readPreferences(body));
  }

  @Get('pending')
  pending(@Req() request: AuthenticatedRequest) {
    return this.reminders.pending(identityOf(request));
  }

  @Put('groups/:group/confirmation')
  confirm(@Req() request: AuthenticatedRequest, @Param('group') group: string, @Body() body: unknown) {
    return this.reminders.confirm(identityOf(request), readReminderGroup(group), readConfirmation(body));
  }

  @Put('groups/:group/deferral')
  defer(@Req() request: AuthenticatedRequest, @Param('group') group: string, @Body() body: unknown) {
    return this.reminders.defer(identityOf(request), readReminderGroup(group), readDeferralDay(body));
  }
}
