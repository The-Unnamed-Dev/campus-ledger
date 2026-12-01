import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import * as Keychain from 'react-native-keychain';
import { validDate } from '../calendar/calendar';
import type { Direction, LedgerDateRange, RangeKey } from './ledgerFormat';

export type LedgerFilters = {
  range: RangeKey;
  custom: { from?: string; to?: string };
  direction: 'all' | Direction;
  categoryId?: string | null;
};

export const DEFAULT_LEDGER_FILTERS: LedgerFilters = { range: 'month', custom: {}, direction: 'all' };

const cached = new Map<string, LedgerFilters>();
let writes = Promise.resolve();

async function readFilters(service: string, userId: string): Promise<LedgerFilters> {
  const saved = await Keychain.getGenericPassword({ service });
  if (!saved || saved.username !== userId) return DEFAULT_LEDGER_FILTERS;
  const value = JSON.parse(saved.password) as LedgerFilters | null;
  if (!value || !['month', 'week', 'today', 'custom'].includes(value.range) ||
    !['all', 'expense', 'income'].includes(value.direction) || !value.custom ||
    ![value.custom.from, value.custom.to].every(date => date === undefined || (typeof date === 'string' && validDate(date))) ||
    (value.categoryId != null && typeof value.categoryId !== 'string')) return DEFAULT_LEDGER_FILTERS;
  return value;
}

function writeFilters(service: string, userId: string, value: LedgerFilters) {
  cached.set(service, value);
  writes = writes.then(async () => {
    await Keychain.setGenericPassword(userId, JSON.stringify(value), {
      service,
      storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
      securityLevel: Keychain.SECURITY_LEVEL.SECURE_SOFTWARE,
      accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  }).catch(() => undefined);
}

export function useLedgerFilters(baseUrl: string, userId: string | undefined, remember: boolean, context?: LedgerDateRange) {
  const service = remember && userId
    ? `campus-ledger:ledger-filters:${encodeURIComponent(baseUrl)}:${encodeURIComponent(userId)}` : undefined;
  const restore = !context && service !== undefined;
  const stored = restore ? cached.get(service) : undefined;
  const [filters, setFilters] = useState<LedgerFilters>(() => context
    ? { ...DEFAULT_LEDGER_FILTERS, range: 'custom', custom: context }
    : stored ?? DEFAULT_LEDGER_FILTERS);
  const [readyService, setReadyService] = useState(stored ? service : undefined);
  const lastRestored = useRef(stored);
  const contextFrom = context?.from;
  const contextTo = context?.to;

  useEffect(() => {
    if (!service || !userId || !contextFrom || !contextTo) return;
    const value: LedgerFilters = { ...DEFAULT_LEDGER_FILTERS, range: 'custom', custom: { from: contextFrom, to: contextTo } };
    lastRestored.current = value;
    writeFilters(service, userId, value);
  }, [contextFrom, contextTo, service, userId]);

  useFocusEffect(useCallback(() => {
    if (!restore || !service || !userId) return;
    const current = cached.get(service);
    const apply = (value: LedgerFilters) => {
      if (lastRestored.current !== value) {
        lastRestored.current = value;
        setFilters(value);
      }
      setReadyService(service);
    };
    if (current) {
      apply(current);
      return;
    }
    let live = true;
    readFilters(service, userId).then(value => {
      if (!live) return;
      const resolved = cached.get(service) ?? value;
      cached.set(service, resolved);
      apply(resolved);
    }, () => {
      if (live) apply(cached.get(service) ?? DEFAULT_LEDGER_FILTERS);
    });
    return () => { live = false; };
  }, [restore, service, userId]));

  const saveFilters = (value: LedgerFilters) => {
    setFilters(value);
    if (!service || !userId) return;
    lastRestored.current = value;
    writeFilters(service, userId, value);
  };

  const clearCategory = useCallback((id: string) => {
    setFilters(current => current.categoryId === id ? { ...current, categoryId: undefined } : current);
    const previous = service ? cached.get(service) : undefined;
    if (service && userId && previous?.categoryId === id) {
      const value = { ...previous, categoryId: undefined };
      lastRestored.current = value;
      writeFilters(service, userId, value);
    }
  }, [service, userId]);

  return { filters, ready: !restore || readyService === service, setFilters, saveFilters, clearCategory };
}
