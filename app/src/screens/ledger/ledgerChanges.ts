import { useSyncExternalStore } from 'react';
import { useSession } from '../../auth/context';

export const ledgerRefreshAfterMs = 60_000;

class LedgerChanges {
  private revision = 0;
  private listeners = new Set<() => void>();

  snapshot = () => this.revision;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  notify() {
    this.revision += 1;
    this.listeners.forEach(listener => listener());
  }
}

const sessions = new WeakMap<AbortSignal, LedgerChanges>();
const inactive = new LedgerChanges();

function changesFor(signal: AbortSignal) {
  let changes = sessions.get(signal);
  if (!changes) {
    changes = new LedgerChanges();
    sessions.set(signal, changes);
  }
  return changes;
}

export function notifyLedgerChanged(signal?: AbortSignal) {
  if (signal && !signal.aborted) changesFor(signal).notify();
}

export function useLedgerChanges() {
  const { manager, state } = useSession();
  let signal: AbortSignal | undefined;
  if (state.status === 'authenticated') {
    try { signal = manager.scope().signal; } catch { /* Session ended. */ }
  }
  const changes = signal && !signal.aborted ? changesFor(signal) : inactive;
  return { signal, revision: useSyncExternalStore(changes.subscribe, changes.snapshot) };
}
