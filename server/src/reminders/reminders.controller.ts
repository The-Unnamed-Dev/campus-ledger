import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import {
  invalidReminder, readConfirmation, readDeferral, readPreferences, readReminderGroup,
} from './reminder-input.js';
import { RemindersService } from './reminders.service.js';

function identityOf(request: AuthenticatedRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  return request.identity;
}

interface ReminderRequest extends AuthenticatedRequest {
  headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string };
}

function validateNoParameters(request: ReminderRequest, query: Record<string, unknown>) {
  const length = request.headers['content-length'];
  if (Object.keys(query).length || request.headers['transfer-encoding'] !== undefined ||
      (length !== undefined && length !== '0')) throw invalidReminder();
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

  @Get('daily-ledger-status')
  dailyLedgerStatus(@Req() request: ReminderRequest, @Query() query: Record<string, unknown>) {
    const identity = identityOf(request);
    validateNoParameters(request, query);
    return this.reminders.dailyLedgerStatus(identity);
  }

  @Post('budget-alerts/evaluate')
  @HttpCode(200)
  evaluateBudgetAlerts(@Req() request: ReminderRequest, @Query() query: Record<string, unknown>) {
    const identity = identityOf(request);
    validateNoParameters(request, query);
    return this.reminders.evaluateBudgetAlerts(identity);
  }

  @Put('groups/:group/confirmation')
  confirm(@Req() request: AuthenticatedRequest, @Param('group') group: string, @Body() body: unknown) {
    return this.reminders.confirm(identityOf(request), readReminderGroup(group), readConfirmation(body));
  }

  @Put('groups/:group/deferral')
  defer(@Req() request: AuthenticatedRequest, @Param('group') group: string, @Body() body: unknown) {
    const identity = identityOf(request);
    const reminderGroup = readReminderGroup(group);
    const { businessDay, ids } = readDeferral(body);
    return this.reminders.defer(identity, reminderGroup, businessDay, ids);
  }
}
