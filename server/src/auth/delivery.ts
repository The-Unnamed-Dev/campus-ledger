import { AuthProblem } from './auth-error.js';
import type { ContactKind } from './registration.dto.js';

export const AUTH_DELIVERY = Symbol('AUTH_DELIVERY');
export interface VerificationMessage {
  challengeId: string;
  contactType: ContactKind;
  contact: string;
  code: string;
  resetLink?: string;
  securityNotice?: boolean;
}
export interface AuthDelivery {
  deliver(message: VerificationMessage, signal: AbortSignal): Promise<void>;
}

// 接收端只供同进程驱动使用，Controller 和公开 API 不提供读接口。
export class TestInbox implements AuthDelivery {
  private readonly messages = new Map<string, { message: VerificationMessage; expires: number }>();
  async deliver(message: VerificationMessage, signal: AbortSignal): Promise<void> {
    for (const [id, entry] of this.messages) if (entry.expires <= Date.now()) this.messages.delete(id);
    if (signal.aborted || this.messages.size >= 1024) throw new AuthProblem('SERVICE_UNAVAILABLE');
    this.messages.set(message.challengeId, { message: { ...message }, expires: Date.now() + (message.resetLink ? 900000 : 300000) });
  }
  take(challengeId: string): VerificationMessage | undefined {
    const message = this.messages.get(challengeId);
    this.messages.delete(challengeId);
    return message && message.expires > Date.now() ? message.message : undefined;
  }
  clear(): void { this.messages.clear(); }
  onModuleDestroy(): void { this.clear(); }
}

export class DisabledDelivery implements AuthDelivery {
  async deliver(): Promise<void> { throw new AuthProblem('SERVICE_UNAVAILABLE'); }
}

export async function deliverWithinBudget(delivery: AuthDelivery, message: VerificationMessage): Promise<void> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      delivery.deliver(message, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new AuthProblem('SERVICE_UNAVAILABLE')); }, 5000);
      }),
    ]);
  } catch { throw new AuthProblem('SERVICE_UNAVAILABLE'); }
  finally { clearTimeout(timer); controller.abort(); }
}
