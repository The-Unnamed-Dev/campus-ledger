
import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AiCredentialCrypto, credentialEnvironment, credentialFingerprint } from './ai-credential-crypto.js';

export const AI_PROVIDER = 'huawei-maas';
export const AI_MODEL = 'deepseek-v4.1-flash-1017';
const PROVIDER_VERSION_PREFIX = `${AI_PROVIDER}:`;

export function isCurrentCredentialVersion(version: string): boolean {
  return version.startsWith(PROVIDER_VERSION_PREFIX);
}

export function currentCredentialVersion(revision: number, slot: number): string {
  return `${PROVIDER_VERSION_PREFIX}pool-${revision}:${slot}`;
}

export interface AiModelCredential {
  readonly provider: typeof AI_PROVIDER;
  readonly model: typeof AI_MODEL;
  readonly slot: number;
  readonly key: string;
  readonly version: string;
}

export abstract class AiModelCredentials {
  abstract enabled(): boolean;
  abstract candidates(tx?: Prisma.TransactionClient): readonly AiModelCredential[] | Promise<readonly AiModelCredential[]>;
  abstract rejected(credential: AiModelCredential): void;
}

@Injectable()
export class ManagedAiModelCredentials extends AiModelCredentials {
  private readonly logger = new Logger(ManagedAiModelCredentials.name);

  constructor(private readonly prisma: PrismaService, private readonly crypto: AiCredentialCrypto) { super(); }

  enabled(): boolean {
    const environment = process.env.NODE_ENV;
    return (environment === 'development' || environment === 'test' || environment === 'production') && process.env.AI_MODEL_ENABLED === 'true';
  }

  async candidates(tx?: Prisma.TransactionClient): Promise<readonly AiModelCredential[]> {
    if (!this.enabled()) return [];
    if (!tx) return this.prisma.$transaction(inner => this.candidates(inner), { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
    const environment = credentialEnvironment();
    // This is the same lock used by allocation and every administrator mutation. Selection and
    // send admission cannot straddle a committed disable/replace on another backend instance.
    await lockCredentialEnvironment(tx, environment);
    const rows = await tx.aiManagedCredential.findMany({ where: { environment, enabled: true }, orderBy: { slot: 'asc' } });
    return rows.filter(row => isCurrentCredentialVersion(row.version)).map(row => {
      const key = this.crypto.open(row.ciphertext, environment);
      if (credentialFingerprint(key) !== row.fingerprint) throw new ServiceUnavailableException();
      return { provider: AI_PROVIDER, model: AI_MODEL, slot: row.slot, key, version: row.version };
    });
  }

  rejected(): void {
    this.logger.warn('华为云 MaaS 拒绝小禾模型凭据');
  }
}

export async function lockCredentialEnvironment(tx: Prisma.TransactionClient, environment: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO ai_model_budgets (environment) VALUES (${environment})
    ON DUPLICATE KEY UPDATE environment = environment`;
}
