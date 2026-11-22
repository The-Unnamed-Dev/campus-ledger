import { Body, Controller, Headers, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey } from './create-entry.dto.js';
import { planInstallment } from './installment.js';
import { LEDGER_CAPABILITY, type LedgerCapability } from './ledger-capability.js';
import { digestIdempotencyKey, fingerprintInstallment } from './ledger-idempotency.js';
import { validateRawInstallment, type LedgerHttpRequest } from './ledger-ingress.js';
import { LedgerProblem } from './ledger-problem.js';
import { LedgerRuntime } from './ledger.service.js';
import { PrismaLedgerStore } from './prisma-ledger.store.js';

type InstallmentRequest = LedgerHttpRequest & AuthenticatedRequest & { originalUrl: string };

@Controller('ledger/installments')
export class LedgerInstallmentController {
  constructor(
    private readonly store: PrismaLedgerStore,
    private readonly runtime: LedgerRuntime,
    @Inject(LEDGER_CAPABILITY) private readonly capability: LedgerCapability,
  ) {}

  @Post()
  @HttpCode(201)
  async create(
    @Req() request: InstallmentRequest,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    const identity = request.identity;
    if (!identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    if (!this.capability.mutationsEnabled || !this.capability.installmentsEnabled) {
      throw new LedgerProblem('LEDGER_TEMPORARILY_UNAVAILABLE');
    }
    validateRawInstallment(request);
    const keyDigest = digestIdempotencyKey(ledgerIdempotencyKey(key));
    const plan = planInstallment(body);
    const fingerprint = fingerprintInstallment(plan);
    return this.store.createInstallment(identity, { keyDigest, fingerprint, plan, now: this.runtime.now() });
  }
}
