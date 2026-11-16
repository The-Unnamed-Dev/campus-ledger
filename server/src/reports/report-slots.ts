import { Injectable } from '@nestjs/common';
import { REPORT_LIMITS } from './report-model.js';

/**
 * Process-local export capacity: at most two in-flight files per process and
 * one per user, shared across sessions, formats and periods. The caller holds
 * the returned release function across snapshot, generation, transmission and
 * cleanup. Over-capacity requests are rejected, never queued.
 */
@Injectable()
export class ReportSlots {
  private active = 0;
  private readonly users = new Set<string>();

  tryAcquire(userId: string): (() => void) | null {
    if (this.active >= REPORT_LIMITS.concurrentExports || this.users.has(userId)) return null;
    this.active += 1;
    this.users.add(userId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.users.delete(userId);
    };
  }
}
