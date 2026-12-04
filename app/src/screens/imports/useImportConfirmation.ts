import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiClient, ApiError } from '../../api/client';
import { requestId } from '../../auth/operations';
import type { SessionManager } from '../../auth/session';
import { notifyLedgerChanged } from '../ledger/ledgerChanges';
import type { LedgerDateRange } from '../ledger/ledgerFormat';
import {
  ConfirmationReceipt,
  ConfirmationRequest,
  confirmImport,
  Preview,
} from './importApi';
import {
  confirmationStore,
  ConfirmationReview,
  readReceiptDateRange,
  reviewConfirmation,
  validateReceipt,
} from './importConfirmation';

type Ready = { stage: 'ready'; preview: Preview; review: ConfirmationReview };
type Pending = {
  stage: 'pending' | 'unavailable';
  request: ConfirmationRequest;
  review?: ConfirmationReview;
  message: string;
};
type State =
  | { stage: 'loading' | 'storageError' | 'preparing' }
  | { stage: 'idle'; message?: string }
  | Ready
  | Pending
  | {
      stage: 'result';
      request: ConfirmationRequest;
      receipt: ConfirmationReceipt;
      review?: ConfirmationReview;
      message?: string;
    }
  | {
      stage: 'recheck';
      message: string;
      request: ConfirmationRequest;
      refresh: boolean;
    };

const rejected: Record<string, string> = {
  IMPORT_VERSION_CONFLICT: '预览版本已变化，请重新核对后再确认',
  IMPORT_DECISION_REQUIRED: '仍有未选择入账或跳过的记录',
  IMPORT_ROW_NOT_ELIGIBLE: '有记录不满足入账条件，请重新核对',
  CATEGORY_UNAVAILABLE: '分类已不可用，请重新核对预览',
  IMPORT_NOTHING_SELECTED: '请至少选择一行入账',
  IMPORT_REVIEW_UNAVAILABLE: '此批次无法审阅，请重新上传',
  IMPORT_SOURCE_CONFLICT: '账本已有新的重复记录，请重新上传并核对',
};

type Task = (
  client: ApiClient,
  signal: AbortSignal,
  current: () => boolean,
) => Promise<void>;

export function useImportConfirmation(manager: SessionManager, userId: string) {
  const store = useMemo(
    () => confirmationStore(manager.baseUrl, userId),
    [manager.baseUrl, userId],
  );
  const [state, setState] = useState<State>({ stage: 'loading' });
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    store.read().then(
      request => {
        if (!live) return;
        setState(
          request
            ? {
                stage: 'pending',
                request,
                review: request.review,
                message: '发现待核对的确认请求，请核对原入账结果',
              }
            : { stage: 'idle' },
        );
      },
      () => {
        if (live) setState({ stage: 'storageError' });
      },
    );
    return () => {
      live = false;
      operation.current?.abort();
      operation.current = null;
    };
  }, [readAttempt, store]);

  async function run(task: Task, onError: () => void) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    let scope: ReturnType<SessionManager['scope']> | undefined;
    const abort = () => controller.abort();
    setBusy(true);
    try {
      scope = manager.scope();
      scope.signal.addEventListener('abort', abort, { once: true });
      const current = () =>
        !controller.signal.aborted &&
        scope?.current() === true &&
        manager.snapshot().userId === userId;
      if (!current()) {
        onError();
        return;
      }
      await task(scope.client, controller.signal, current);
    } catch {
      if (!controller.signal.aborted && operation.current === controller)
        onError();
    } finally {
      scope?.signal.removeEventListener('abort', abort);
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  async function send(
    client: ApiClient,
    signal: AbortSignal,
    current: () => boolean,
    request: ConfirmationRequest,
    review?: ConfirmationReview,
  ) {
    try {
      const receipt = validateReceipt(
        await confirmImport(client, request, signal),
        request,
        review,
      );
      if (!current()) return;
      notifyLedgerChanged(manager.scope().signal);
      setState({ stage: 'result', request, receipt, review });
    } catch (error) {
      if (!current()) return;
      const code = error instanceof ApiError ? error.code : '';
      if (code === 'IDEMPOTENCY_RESULT_UNAVAILABLE') {
        setState({
          stage: 'unavailable',
          request,
          message: '原回执已无法恢复，请查看账单并核对原有入账记录',
        });
      } else if (Object.hasOwn(rejected, code)) {
        setState({
          stage: 'recheck',
          request,
          message: rejected[code],
          refresh: ![
            'IMPORT_SOURCE_CONFLICT',
            'IMPORT_REVIEW_UNAVAILABLE',
          ].includes(code),
        });
      } else {
        setState({
          stage: 'pending',
          request,
          review,
          message:
            code === 'REQUEST_IN_PROGRESS'
              ? '原确认请求正在处理，请稍后核对原结果'
              : '暂时无法核对确认结果，请重试原请求',
        });
      }
    }
  }

  return {
    state,
    busy,
    prepare: (preview: Preview, onConflict: () => void) => {
      if (
        state.stage !== 'idle' ||
        !preview.confirmationAvailable ||
        operation.current
      )
        return;
      return run(
        async (client, signal, current) => {
          setState({ stage: 'preparing' });
          try {
            const review = await reviewConfirmation(client, preview, signal);
            if (current()) setState({ stage: 'ready', preview, review });
          } catch (error) {
            if (!current()) return;
            const message =
              error instanceof ApiError && Object.hasOwn(rejected, error.code)
                ? error.message
                : '暂时无法核对待入账记录';
            setState({ stage: 'idle', message });
            if (
              error instanceof ApiError &&
              error.code === 'IMPORT_VERSION_CONFLICT'
            )
              onConflict();
          }
        },
        () => setState({ stage: 'idle', message: '请先确认登录状态' }),
      );
    },
    submit: () => {
      if (state.stage !== 'ready') return;
      return run(
        async (client, signal, current) => {
          if (Date.parse(state.preview.expiresAt) <= Date.now()) {
            setState({ stage: 'idle', message: '预览已过期，请重新选择账单' });
            return;
          }
          const request = {
            batchId: state.preview.id,
            version: state.preview.version,
            key: requestId(),
            review: state.review,
          };
          const saved = await store.reserve(request, current);
          if (!saved || !current()) return;
          if (saved.key !== request.key) {
            setState({
              stage: 'pending',
              request: saved,
              review: saved.review,
              message: '请先核对已有的确认请求',
            });
            return;
          }
          setState({
            stage: 'pending',
            request,
            review: state.review,
            message: '正在确认入账…',
          });
          await send(client, signal, current, request, state.review);
        },
        () => setState({ stage: 'storageError' }),
      );
    },
    retry: () => {
      if (state.stage === 'storageError') {
        setState({ stage: 'loading' });
        setReadAttempt(attempt => attempt + 1);
      } else if (state.stage === 'pending') {
        return run(
          (client, signal, current) =>
            send(client, signal, current, state.request, state.review),
          () => setState({ ...state, message: '请登录原账户后再次核对' }),
        );
      }
    },
    finish: (
      after?: (request: ConfirmationRequest, refresh: boolean, dateRange?: LedgerDateRange) => void,
      destination?: 'ledger',
    ) => {
      if (operation.current) return;
      if (state.stage === 'ready') setState({ stage: 'idle' });
      if (
        state.stage === 'unavailable' ||
        state.stage === 'recheck' ||
        state.stage === 'result'
      ) {
        return run(
          async (client, signal, current) => {
            const dateRange = destination === 'ledger' && state.stage === 'result'
              ? state.review?.dateRange ?? await readReceiptDateRange(client, state.receipt, signal)
              : undefined;
            if (!current()) return;
            await store.clear(state.request);
            if (!current()) return;
            setState({ stage: 'idle' });
            const refresh = state.stage === 'recheck' && state.refresh;
            if (destination === 'ledger') after?.(state.request, refresh, dateRange);
            else after?.(state.request, refresh);
          },
          () => setState({ ...state, message: '无法更新本机确认记录，请重试' }),
        );
      }
    },
  };
}
