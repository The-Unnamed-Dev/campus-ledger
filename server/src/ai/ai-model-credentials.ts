
import { Injectable, Logger } from '@nestjs/common';

export const AI_PROVIDER = 'tongji-agi';
export const AI_MODEL = 'DeepSeek-V4.1-Flash';

export interface AiModelCredential {
  readonly provider: typeof AI_PROVIDER;
  readonly model: typeof AI_MODEL;
  readonly key: string;
  readonly version: string;
}

export abstract class AiModelCredentials {
  abstract enabled(): boolean;
  abstract select(): AiModelCredential | null;
  abstract rejected(credential: AiModelCredential): void;
}

@Injectable()
export class EnvironmentAiModelCredentials extends AiModelCredentials {
  private readonly logger = new Logger(EnvironmentAiModelCredentials.name);

  enabled(): boolean {
    const environment = process.env.NODE_ENV;
    return (environment === 'development' || environment === 'test') && process.env.AI_MODEL_ENABLED === 'true';
  }

  select(): AiModelCredential | null {
    if (!this.enabled()) return null;
    const slot = process.env.AI_MODEL_ACTIVE_SLOT ?? '1';
    const version = process.env.AI_MODEL_CONFIG_VERSION;
    if (!/^[123]$/.test(slot) || !version || !/^[A-Za-z0-9_.-]{1,32}$/.test(version)) return null;

    const key = process.env[`AI_MODEL_DEFAULT_KEY_${slot}`];
    if (!key || !/^[A-Za-z0-9_-]{16,256}$/.test(key)) return null;
    return { provider: AI_PROVIDER, model: AI_MODEL, key, version: `${version}:${slot}` };
  }

  rejected(): void {
    this.logger.warn('同济 AGI 拒绝小禾模型凭据');
  }
}
