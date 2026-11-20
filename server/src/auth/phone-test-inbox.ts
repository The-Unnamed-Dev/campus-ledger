import { unavailable } from './auth-error.js';
import type { PhoneVerificationDelivery, PhoneVerificationMessage } from './pnvs-delivery.js';

export class PhoneTestInbox implements PhoneVerificationDelivery {
  private readonly messages = new Map<string, { value: PhoneVerificationMessage; expiresAt: number }>();

  async deliver(value: PhoneVerificationMessage, signal: AbortSignal): Promise<void> {
    const now = Date.now();
    for (const [id, entry] of this.messages) {
      if (entry.expiresAt <= now) this.messages.delete(id);
    }
    if (signal.aborted || this.messages.size >= 1024) throw unavailable();
    this.messages.set(value.challengeId, { value, expiresAt: now + 300_000 });
  }

  take(id: string): PhoneVerificationMessage | undefined {
    const entry = this.messages.get(id);
    this.messages.delete(id);
    return entry && entry.expiresAt > Date.now() ? entry.value : undefined;
  }

  onModuleDestroy(): void {
    this.messages.clear();
  }
}
