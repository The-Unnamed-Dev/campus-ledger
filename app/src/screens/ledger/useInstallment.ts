import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from '../../auth/context';
import { requestId } from '../../auth/operations';
import { PENDING_DEFAULT } from './addEntry';
import { installmentFailure, installmentStorage, validateInstallmentResult, type PendingInstallment } from './installment';
import { createInstallment, type InstallmentBody, type InstallmentResult } from './ledgerApi';
import { rememberCampusEntry } from '../../game/campusRecentEntry';
import { notifyLedgerChanged } from './ledgerChanges';

const writes = new Set<string>();
const STORAGE_ERROR = '无法读取或安全保存本机分期请求，请重试检查。';

export function useInstallment(onSaved: () => void) {
  const { manager, state } = useSession();
  const userId = state.status === 'authenticated' ? state.userId : undefined;
  const storage = useMemo(
    () => userId ? installmentStorage(manager.baseUrl, userId) : undefined,
    [manager.baseUrl, userId],
  );
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<PendingInstallment>();
  const [conflict, setConflict] = useState(false);
  const [result, setResult] = useState<InstallmentResult>();
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt(value => value + 1), []);

  useEffect(() => {
    let active = true;
    setReady(false);
    setPending(undefined);
    setError('');
    setConflict(false);
    setResult(undefined);
    if (storage) {
      storage.read().then(record => {
        if (!active) return;
        setPending(record);
        if (record) setError(PENDING_DEFAULT);
        setReady(true);
      }).catch(() => {
        if (active) setError(STORAGE_ERROR);
      });
    } else {
      setError('请重新登录后继续分期记账。');
    }
    return () => { active = false; };
  }, [storage, attempt]);

  const run = async (body?: InstallmentBody) => {
    if (!storage || !ready || writes.has(storage.service)) return;
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      setError('请重新登录后继续分期记账。');
      return;
    }
    writes.add(storage.service);
    setBusy(true);
    setError('');
    try {
      let record = await storage.read();
      if (!scope.current()) return;
      if (record && body) {
        setPending(record);
        setError(PENDING_DEFAULT);
        return;
      }
      if (!record && !body) {
        setReady(false);
        setError('本机已无原分期请求，请先到账单核对，再检查本机状态。');
        return;
      }
      const retry = record !== undefined;
      if (!record && body) {
        record = { body, key: requestId() };
        await storage.save(record);
      }
      if (!record || !scope.current()) return;

      let confirmed: InstallmentResult;
      try {
        confirmed = validateInstallmentResult(
          await createInstallment(scope.client, record.body, record.key, scope.signal), record.body,
        );
      } catch (caught) {
        const failure = installmentFailure(caught, retry);
        // On a retry even an authenticated rejection can follow an already committed write.
        if (failure.kind === 'fixable' || failure.kind === 'session') {
          await storage.clear(record.key);
          if (scope.current()) setPending(undefined);
        } else if (scope.current()) {
          setPending(record);
          setConflict(failure.kind === 'conflict');
        }
        if (scope.current()) setError(failure.message);
        return;
      }

      let cleared = true;
      try { await storage.clear(record.key); } catch { cleared = false; }
      if (!scope.current()) return;
      setPending(undefined);
      setResult(confirmed);
      if (!cleared) setError('分期已确认。本机原请求仍保留，下次可用原请求核对。');
      rememberCampusEntry(manager, confirmed.entries[0].id, scope.current);
      notifyLedgerChanged(scope.signal);
      onSaved();
    } catch {
      if (scope.current()) {
        setReady(false);
        setError(STORAGE_ERROR);
      }
    } finally {
      writes.delete(storage.service);
      setBusy(false);
    }
  };

  const abandon = async () => {
    if (!storage || !pending || writes.has(storage.service)) return false;
    writes.add(storage.service);
    setBusy(true);
    try {
      await storage.clear(pending.key);
      setPending(undefined);
      setConflict(false);
      return true;
    } catch {
      setError(STORAGE_ERROR);
      return false;
    } finally {
      writes.delete(storage.service);
      setBusy(false);
    }
  };

  return { ready, busy, error, pending, conflict, result, reload, run, abandon };
}
