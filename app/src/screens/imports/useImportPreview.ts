import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import type { SessionManager } from '../../auth/session';
import { requestId } from '../../auth/operations';
import { BillFile, pickBill } from './billFile';
import {
  cancelPreview,
  ImportBatch,
  Preview,
  PreviewFilter,
  readPreview,
  uploadBill,
} from './importApi';

type Upload = { file: BillFile; key: string };
type Read = {
  batch: ImportBatch;
  name: string;
  page: number;
  filter: PreviewFilter;
};
type Cancel = { batch: ImportBatch; key: string };
type State = {
  stage: 'select' | 'upload' | 'parse' | 'preview';
  name?: string;
  preview?: Preview;
  filter?: PreviewFilter;
  message?: string;
  retry?: 'upload' | 'read' | 'cancel';
};

const initial: State = { stage: 'select' };
const uploadRetryCodes = new Set([
  'TIMEOUT',
  'NETWORK_ERROR',
  'SERVICE_UNAVAILABLE',
  'REQUEST_IN_PROGRESS',
]);
const terminalCodes = new Set([
  'IMPORT_VERSION_CONFLICT',
  'NOT_FOUND',
  'IMPORT_REVIEW_UNAVAILABLE',
]);
const fileErrorCodes: Record<string, string> = {
  BILL_FILE_TYPE: '请选择微信导出的 .xlsx 文件',
  BILL_FILE_SIZE: '文件不能超过 10 MiB',
  BILL_UNREADABLE: '无法读取所选文件，请重新选择',
  BILL_PICKER_UNAVAILABLE: '暂时无法打开系统文件选择器，请重试',
  IMPORT_FILE_INVALID: '无法解析该文件，请检查后重新选择',
  IMPORT_FORMAT_UNSUPPORTED: '请选择支持的微信支付账单 .xlsx 文件',
  IMPORT_UNSAFE: '该账单无法读取，请重新从微信导出',
  IMPORT_RESOURCE_LIMIT: '账单超过处理限制，请缩短导出日期范围后重试',
};

function codeOf(error: unknown) {
  return error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : '';
}

function batchMessage(batch: Pick<ImportBatch, 'state'>) {
  return batch.state === 'expired'
    ? '预览已过期，请重新选择微信账单'
    : '该预览已不可用，请重新选择微信账单';
}

export function useImportPreview(manager: SessionManager) {
  const [state, setState] = useState<State>(initial);
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const upload = useRef<Upload | null>(null);
  const reading = useRef<Read | null>(null);
  const cancelling = useRef<Cancel | null>(null);

  const releaseUpload = useCallback(() => {
    const value = upload.current;
    upload.current = null;
    value?.file.body.close();
  }, []);

  const reset = useCallback(
    (message?: string) => {
      operation.current?.abort();
      operation.current = null;
      releaseUpload();
      reading.current = null;
      cancelling.current = null;
      setBusy(false);
      setState(message ? { ...initial, message } : initial);
    },
    [releaseUpload],
  );

  useEffect(
    () => () => {
      operation.current?.abort();
      operation.current = null;
      releaseUpload();
    },
    [releaseUpload],
  );

  const expiry = state.preview?.expiresAt;
  useEffect(() => {
    if (!expiry) return;
    const timer = setTimeout(
      () => reset('预览已过期，请重新选择微信账单'),
      Math.min(86_400_000, Math.max(0, Date.parse(expiry) - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [expiry, reset]);

  async function run(
    task: (
      scope: ReturnType<SessionManager['scope']>,
      signal: AbortSignal,
      current: () => boolean,
    ) => Promise<void>,
  ) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    let scope: ReturnType<SessionManager['scope']> | undefined;
    const abort = () => {
      controller.abort();
      if (operation.current === controller) reset();
    };
    try {
      scope = manager.scope();
      scope.signal.addEventListener('abort', abort, { once: true });
      await task(
        scope,
        controller.signal,
        () =>
          operation.current === controller &&
          !controller.signal.aborted &&
          !!scope?.current(),
      );
    } catch (error) {
      if (!controller.signal.aborted && operation.current === controller) {
        const message =
          error instanceof ApiError && error.code === 'SESSION_UNCONFIRMED'
            ? '请先确认登录状态'
            : fileErrorCodes[codeOf(error)] ?? '暂时无法处理账单，请重试';
        setState(previous => ({ ...previous, message }));
      }
    } finally {
      scope?.signal.removeEventListener('abort', abort);
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  type Task = Parameters<typeof run>[0];

  const read: Task = async (scope, signal, current) => {
    const request = reading.current;
    if (!request) return;
    try {
      const page = await readPreview(
        scope.client,
        request.batch,
        request.page,
        request.filter,
        signal,
      );
      if (!current()) return;
      if (page.state !== 'preview_ready') {
        reset(batchMessage(page));
        return;
      }
      if (
        page.id !== request.batch.id ||
        page.version !== request.batch.version
      ) {
        reset('预览已变化，请重新选择微信账单');
        return;
      }
      reading.current = null;
      setState({
        stage: 'preview',
        name: request.name,
        filter: request.filter,
        preview: page,
      });
    } catch (error) {
      if (!current()) return;
      if (terminalCodes.has(codeOf(error))) {
        reset('预览已不可用，请重新选择微信账单');
        return;
      }
      setState(previous => ({
        ...previous,
        message: '暂时无法读取预览',
        retry: 'read',
      }));
    }
  };

  const send: Task = async (scope, signal, current) => {
    const request = upload.current;
    if (!request) return;
    setState({ stage: 'upload', name: request.file.name });
    try {
      const batch = await uploadBill(
        scope.client,
        request.file,
        request.key,
        signal,
      );
      if (!current()) return;
      releaseUpload();
      if (batch.state !== 'preview_ready') {
        reset(batchMessage(batch));
        return;
      }
      reading.current = {
        batch,
        name: request.file.name,
        page: 1,
        filter: 'all',
      };
      setState({ stage: 'parse', name: request.file.name });
      await read(scope, signal, current);
    } catch (error) {
      if (!current()) return;
      const code = codeOf(error);
      if (uploadRetryCodes.has(code)) {
        setState({
          stage: 'select',
          name: request.file.name,
          message: '暂时无法取得上传结果，可重试原文件',
          retry: 'upload',
        });
      } else {
        reset(fileErrorCodes[code] ?? '无法取得预览，请重新选择微信账单');
      }
    }
  };

  const cancel: Task = async (scope, signal, current) => {
    const request = cancelling.current;
    if (!request) return;
    setState({ ...initial, message: '正在取消预览…' });
    try {
      const result = await cancelPreview(
        scope.client,
        request.batch,
        request.key,
        signal,
      );
      if (!current()) return;
      reset(result.state === 'cancelled' ? undefined : batchMessage(result));
    } catch (error) {
      if (!current()) return;
      if (terminalCodes.has(codeOf(error))) {
        reset('预览已不可用，请重新选择微信账单');
        return;
      }
      setState({
        ...initial,
        message: '暂时无法确认取消结果',
        retry: 'cancel',
      });
    }
  };

  const changePage = (page: number, filter: PreviewFilter) =>
    run(async (scope, signal, current) => {
      if (!state.preview) return;
      reading.current = {
        batch: state.preview,
        name: state.name ?? '',
        page,
        filter,
      };
      await read(scope, signal, current);
    });
  const filter = state.filter ?? 'all';

  return {
    state,
    busy,
    filter,
    choose: () =>
      run(async (scope, signal, current) => {
        const file = await pickBill();
        if (!file) return;
        if (!current()) {
          file.body.close();
          return;
        }
        let key: string;
        try {
          key = requestId();
        } catch (error) {
          file.body.close();
          throw error;
        }
        releaseUpload();
        reading.current = null;
        cancelling.current = null;
        upload.current = { file, key };
        await send(scope, signal, current);
      }),
    retry: () => {
      if (state.retry === 'upload') return run(send);
      if (state.retry === 'read') return run(read);
      if (state.retry === 'cancel') return run(cancel);
    },
    setFilter: (next: PreviewFilter) => {
      if (next !== filter) return changePage(1, next);
    },
    goToPage: (page: number) => {
      if (!state.preview) return;
      const { page: currentPage, limit, totalRows } = state.preview.pagination;
      if (
        page >= 1 &&
        page <= Math.ceil(totalRows / limit) &&
        page !== currentPage
      ) {
        return changePage(page, filter);
      }
    },
    cancel: () => {
      if (busy || !state.preview) {
        reset();
        return;
      }
      const batch = state.preview;
      return run(async (scope, signal, current) => {
        cancelling.current = { batch, key: requestId() };
        await cancel(scope, signal, current);
      });
    },
  };
}
