
import { Injectable, Logger } from '@nestjs/common';

export const AI_PROVIDER = 'tongji-agi';
export const AI_MODEL = 'DeepSeek-V4.1-Flash';

export interface AiModelCredential {
  readonly provider: typeof AI_PROVIDER;
  readonly model: typeof AI_MODEL;
  readonly slot: number;
  readonly key: string;
  readonly version: string;
}

export abstract class AiModelCredentials {
  abstract enabled(): boolean;
  abstract candidates(): readonly AiModelCredential[];
  abstract rejected(credential: AiModelCredential): void;
}

@Injectable()
export class EnvironmentAiModelCredentials extends AiModelCredentials {
  private readonly logger = new Logger(EnvironmentAiModelCredentials.name);

  enabled(): boolean {
    const environment = process.env.NODE_ENV;
    return (environment === 'development' || environment === 'test') && process.env.AI_MODEL_ENABLED === 'true';
  }

  candidates(): readonly AiModelCredential[] {
    if (!this.enabled()) return [];
    const active = process.env.AI_MODEL_ACTIVE_SLOT;
    const version = process.env.AI_MODEL_CONFIG_VERSION;
    if ((active !== undefined && !/^[123]$/.test(active)) || !version || !/^[A-Za-z0-9_.-]{1,32}$/.test(version)) return [];

    const seen = new Set<string>();
    const credentials: AiModelCredential[] = [];
    for (const slot of [1, 2, 3]) {
      if (active !== undefined && active !== String(slot)) continue;
      const key = process.env[`AI_MODEL_DEFAULT_KEY_${slot}`];
      if (!key || !/^[A-Za-z0-9_-]{16,256}$/.test(key) || seen.has(key)) continue;
      seen.add(key);
      credentials.push({ provider: AI_PROVIDER, model: AI_MODEL, slot, key, version: `${version}:${slot}` });
    }
    return credentials;
  }

  rejected(): void {
    this.logger.warn('同济 AGI 拒绝小禾模型凭据');
  }
}
