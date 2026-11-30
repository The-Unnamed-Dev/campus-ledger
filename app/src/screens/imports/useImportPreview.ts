import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import type { SessionManager } from '../../auth/session';
import { requestId } from '../../auth/operations';
import { Category, listCategories } from '../ledger/ledgerApi';
import { BillFile, pickBill } from './billFile';
import {
  applyDefaultDecisions,
  bulkDecideRows,
  type BulkDecisionScope,
  cancelPreview,
  ConfirmationRequest,
  ImportBatch,
  ImportDecision,
  ImportRow,
  Preview,
  PreviewFilter,
  readPreview,
  RowChoice,
  updateImportRow,
  uploadBill,
} from './importApi';
import { importRequestStore } from './importConfirmation';

type Upload = { file: BillFile; key: string };
type Read = {
  batch: Pick<ImportBatch, 'id' | 'version'>;
  name: string;
  page: number;
  filter: PreviewFilter;
  allowVersionRefresh?: boolean;
};
type Cancel = { batch: ImportBatch; key: string };
type RowLocator = Pick<ImportRow, 'ordinal' | 'source'>;
type AliasRequest = ConfirmationRequest & {
  row: RowLocator;
  choice: RowChoice;
};
type RowUpdate = {
  read: Read;
  row: RowLocator;
  choice: RowChoice;
  key: string;
  alias?: AliasRequest;
};
type State = {
  stage: 'select' | 'upload' | 'parse' | 'preview';
  name?: string;
  preview?: Preview;
  filter?: PreviewFilter;
  message?: string;
  aliasNotice?: string;
  rowErrorOrdinal?: number;
  retry?: 'upload' | 'read' | 'cancel' | 'row';
  categories?: Category[];
};

const initial: State = { stage: 'select' };
const initialFilter: PreviewFilter = 'auto';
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
const rowErrors: Record<string, string> = {
  INVALID_AMOUNT: '请检查金额',
  INVALID_BUSINESS_DATE: '请检查交易日期',
  INVALID_DIRECTION: '请选择收支方向',
  CATEGORY_UNAVAILABLE: '分类不可用，请重新选择或设为未分类',
  IMPORT_ROW_NOT_ELIGIBLE: '该行暂不能入账，请补齐修正或选择跳过',
  INVALID_REQUEST: '请检查修正内容',
  INVALID_IDEMPOTENCY_KEY: '操作标识无效，请重新保存',
  IDEMPOTENCY_CONFLICT: '操作标识冲突，请重新保存',
  MERCHANT_ALIAS_UNAVAILABLE: '原始交易对象无法用于保存别名，可选择只改本次',
};
const aliasResults = {
  created: '已保存个人别名',
  replaced: '已更新个人别名',
  unchanged: '个人别名已存在',
};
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

export function useImportPreview(manager: SessionManager, userId?: string) {
  const [state, setState] = useState<State>(initial);
  const [activity, setActivity] = useState<'action' | 'page' | null>(null);
  const busy = activity !== null;
  const operation = useRef<AbortController | null>(null);
  const upload = useRef<Upload | null>(null);
  const reading = useRef<Read | null>(null);
  const cancelling = useRef<Cancel | null>(null);
  const updating = useRef<RowUpdate | null>(null);
  const aliasStore = useMemo(
    () =>
      userId
        ? importRequestStore<AliasRequest>(
            manager.baseUrl,
            userId,
            'alias',
            request =>
              Number.isInteger(request.row?.ordinal) &&
              request.row.ordinal >= 0 &&
              request.row.ordinal < 10000 &&
              typeof request.row.source?.sheet === 'string' &&
              Number.isInteger(request.row.source.row) &&
              request.row.source.row > 0 &&
              request.row.source.row <= 1048576 &&
              request.choice?.saveMerchantAlias === true &&
              typeof request.choice.corrections?.merchant === 'string' &&
              (request.choice.decision === 'include' ||
                request.choice.decision === 'skip'),
          )
        : undefined,
    [manager.baseUrl, userId],
  );
  const [aliasStorage, setAliasStorage] = useState<
    'loading' | 'error' | 'ready'
  >(aliasStore ? 'loading' : 'ready');
  const [aliasReadAttempt, setAliasReadAttempt] = useState(0);
  const restoreAlias = (request: AliasRequest): RowUpdate => ({
    alias: request,
    key: request.key,
    row: request.row,
    choice: request.choice,
    read: {
      batch: { id: request.batchId, version: request.version },
      name: '',
      page: 1,
      filter: 'review',
    },
  });

  useEffect(() => {
    if (!aliasStore) return;
    let live = true;
    aliasStore.read().then(
      request => {
        if (!live) return;
        if (request) {
          updating.current = restoreAlias(request);
          setState({
            stage: 'select',
            retry: 'row',
            message: '发现待核对的个人别名保存请求',
          });
        }
        setAliasStorage('ready');
      },
      () => {
        if (live) setAliasStorage('error');
      },
    );
    return () => {
      live = false;
    };
  }, [aliasStore, aliasReadAttempt]);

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
      updating.current = null;
      setActivity(null);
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
    const timer = setTimeout(() => {
      if (!updating.current?.alias) reset('预览已过期，请重新选择微信账单');
    }, Math.min(86_400_000, Math.max(0, Date.parse(expiry) - Date.now())));
    return () => clearTimeout(timer);
  }, [expiry, reset]);

  async function run<T>(
    task: (
      scope: ReturnType<SessionManager['scope']>,
      signal: AbortSignal,
      current: () => boolean,
    ) => Promise<T>,
    kind: 'action' | 'page' = 'action',
  ): Promise<T | undefined> {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setActivity(kind);
    let scope: ReturnType<SessionManager['scope']> | undefined;
    const abort = () => {
      controller.abort();
      if (operation.current === controller) reset();
    };
    try {
      scope = manager.scope();
      scope.signal.addEventListener('abort', abort, { once: true });
      return await task(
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
        setActivity(null);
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
      setState(previous => ({
        stage: 'preview',
        name: request.name,
        filter: request.filter,
        preview: page,
        categories: previous.categories,
        aliasNotice: previous.aliasNotice,
      }));
    } catch (error) {
      if (!current()) return;
      if (
        request.allowVersionRefresh &&
        error instanceof ApiError &&
        error.code === 'IMPORT_VERSION_CONFLICT'
      ) {
        const version = (
          error.details as { currentVersion?: unknown } | undefined
        )?.currentVersion;
        if (
          typeof version === 'number' &&
          Number.isInteger(version) &&
          version > request.batch.version &&
          version <= 2147483647
        ) {
          reading.current = {
            ...request,
            batch: { id: request.batch.id, version },
            allowVersionRefresh: false,
          };
          await read(scope, signal, current);
          return;
        }
      }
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

  const saveRow: Task = async (scope, signal, current) => {
    const request = updating.current;
    if (!request) return;
    try {
      const { batch } = request.read;
      const result = await updateImportRow(
        scope.client,
        batch,
        request.row,
        request.choice,
        request.key,
        signal,
      );
      if (!current()) return;
      if (
        result?.id !== batch.id ||
        result.ordinal !== request.row.ordinal ||
        result.version !== batch.version + 1 ||
        (request.choice.saveMerchantAlias === true &&
          (!result.merchantAlias ||
            !Object.hasOwn(aliasResults, result.merchantAlias.outcome) ||
            !Number.isInteger(result.merchantAlias.version) ||
            result.merchantAlias.version < 1))
      ) {
        throw new ApiError('INVALID_RESPONSE', '无法核对逐行保存响应');
      }
      if (request.alias) await aliasStore?.clear(request.alias);
      if (!current()) return;
      updating.current = null;
      reading.current = {
        ...request.read,
        batch: { ...batch, version: result.version },
      };
      setState(previous => ({
        ...previous,
        stage: previous.preview ? 'preview' : 'parse',
        rowErrorOrdinal: undefined,
        aliasNotice:
          request.choice.saveMerchantAlias && result.merchantAlias
            ? aliasResults[result.merchantAlias.outcome]
            : undefined,
        message: undefined,
        retry: undefined,
      }));
      await read(scope, signal, current);
    } catch (error) {
      if (!current()) return;
      const code = codeOf(error);
      if (
        request.alias &&
        (code === 'IMPORT_VERSION_CONFLICT' ||
          code === 'MERCHANT_ALIAS_UNAVAILABLE' ||
          (Object.hasOwn(rowErrors, code) && code !== 'IDEMPOTENCY_CONFLICT'))
      ) {
        try {
          await aliasStore?.clear(request.alias);
        } catch {
          if (current())
            setState(previous => ({
              ...previous,
              message: '无法清除别名确认记录，请重试原操作',
              retry: 'row',
            }));
          return;
        }
        if (!current()) return;
        updating.current = null;
      } else if (request.alias) {
        setState(previous => ({
          ...previous,
          rowErrorOrdinal: previous.preview ? request.row.ordinal : undefined,
          message:
            code === 'REQUEST_IN_PROGRESS'
              ? '原别名请求正在处理，请稍后核对'
              : '暂时无法核对个人别名保存结果，请重试原操作',
          retry: 'row',
        }));
        return;
      }
      if (code === 'IMPORT_VERSION_CONFLICT') {
        updating.current = null;
        reading.current = { ...request.read, allowVersionRefresh: true };
        setState({ stage: 'parse', name: request.read.name });
        await read(scope, signal, current);
        return;
      }
      if (terminalCodes.has(code)) {
        reset('预览版本已变化或已失效，请重新上传并核对');
        return;
      }
      if (Object.hasOwn(rowErrors, code)) {
        updating.current = null;
        setState(previous => ({
          ...previous,
          message: rowErrors[code],
          rowErrorOrdinal: previous.preview ? request.row.ordinal : undefined,
          retry: undefined,
        }));
        return;
      }
      setState(previous => ({
        ...previous,
        rowErrorOrdinal: request.row.ordinal,
        message:
          code === 'REQUEST_IN_PROGRESS'
            ? '原操作仍在处理，请稍后重试'
            : '暂时无法确认保存结果，请重试原操作',
        retry: 'row',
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
        filter: initialFilter,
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
      if (updating.current || reading.current || !state.preview) return;
      reading.current = {
        batch: state.preview,
        name: state.name ?? '',
        page,
        filter,
      };
      await read(scope, signal, current);
    }, 'page');
  const filter = state.filter ?? initialFilter;

  return {
    state,
    busy,
    pageLoading: activity === 'page',
    filter,
    aliasStorage,
    retryAliasStorage: () => {
      setAliasStorage('loading');
      setAliasReadAttempt(attempt => attempt + 1);
    },
    reset,
    refresh: (request: { batchId: string; version: number }) =>
      run(async (scope, signal, current) => {
        reading.current = {
          batch: { id: request.batchId, version: request.version },
          name: state.preview?.id === request.batchId ? state.name ?? '' : '',
          page: 1,
          filter: 'review',
          allowVersionRefresh: true,
        };
        setState({ stage: 'parse' });
        await read(scope, signal, current);
      }),
    choose: () =>
      run(async (scope, signal, current) => {
        if (updating.current || aliasStorage !== 'ready') return;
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
      if (state.retry === 'row') return run(saveRow);
    },
    saveRow: (row: ImportRow, choice: RowChoice) =>
      run(async (scope, signal, current) => {
        const preview = state.preview;
        if (
          updating.current ||
          reading.current ||
          !preview ||
          !preview.rows.includes(row) ||
          !row.review
        )
          return;
        const request: RowUpdate = {
          read: {
            batch: preview,
            name: state.name ?? '',
            page: preview.pagination.page,
            filter,
          },
          row,
          choice,
          key: requestId(),
        };
        if (choice.saveMerchantAlias) {
          if (!aliasStore) return;
          const alias: AliasRequest = {
            batchId: preview.id,
            version: preview.version,
            key: request.key,
            row: { ordinal: row.ordinal, source: row.source },
            choice,
          };
          try {
            const reserved = await aliasStore.reserve(alias, current);
            if (!current() || !reserved) return;
            if (reserved.key !== alias.key) {
              updating.current = restoreAlias(reserved);
              setState({
                stage: 'select',
                retry: 'row',
                message: '请先核对原个人别名保存请求',
              });
              return;
            }
            request.alias = alias;
          } catch {
            if (current()) setAliasStorage('error');
            return;
          }
        }
        updating.current = request;
        setState(previous => ({ ...previous, aliasNotice: undefined }));
        await saveRow(scope, signal, current);
      }),
    applyDefaults: () =>
      run(async (scope, signal, current) => {
        const preview = state.preview;
        if (updating.current || reading.current || !preview) return;
        const batch = { id: preview.id, version: preview.version };
        const reload = async (version: number, allowVersionRefresh = false) => {
          reading.current = {
            batch: { id: batch.id, version },
            name: state.name ?? '',
            page: preview.pagination.page,
            filter,
            ...(allowVersionRefresh ? { allowVersionRefresh } : {}),
          };
          await read(scope, signal, current);
        };
        try {
          const result = await applyDefaultDecisions(
            scope.client,
            batch,
            requestId(),
            signal,
          );
          if (!current()) return;
          if (
            result?.id !== batch.id ||
            !Number.isInteger(result.applied) ||
            result.applied < 0 ||
            (result.version !== batch.version &&
              result.version !== batch.version + 1)
          ) {
            throw new ApiError('INVALID_RESPONSE', '无法核对批量确认响应');
          }
          await reload(result.version);
        } catch (error) {
          if (!current()) return;
          if (
            error instanceof ApiError &&
            error.code === 'IMPORT_VERSION_CONFLICT'
          ) {
            await reload(batch.version, true);
            return;
          }
          throw error;
        }
      }),
    decideMany: (decision: ImportDecision, bulk: Omit<BulkDecisionScope, 'decision'> = {}) =>
      run(async (scope, signal, current) => {
        const preview = state.preview;
        if (updating.current || reading.current || !preview) return;
        const batch = { id: preview.id, version: preview.version };
        const reload = async (version: number, allowVersionRefresh = false) => {
          reading.current = {
            batch: { id: batch.id, version },
            name: state.name ?? '',
            page: preview.pagination.page,
            filter,
            ...(allowVersionRefresh ? { allowVersionRefresh } : {}),
          };
          await read(scope, signal, current);
        };
        try {
          const result = await bulkDecideRows(
            scope.client,
            batch,
            { ...bulk, decision },
            requestId(),
            signal,
          );
          if (!current()) return;
          if (
            result?.id !== batch.id ||
            !Number.isInteger(result.applied) ||
            !Number.isInteger(result.blocked) ||
            result.applied < 0 ||
            result.blocked < 0 ||
            (result.version !== batch.version &&
              result.version !== batch.version + 1)
          ) {
            throw new ApiError('INVALID_RESPONSE', '无法核对批量操作响应');
          }
          await reload(result.version);
          return { applied: result.applied, blocked: result.blocked };
        } catch (error) {
          if (!current()) return;
          if (
            error instanceof ApiError &&
            error.code === 'IMPORT_VERSION_CONFLICT'
          ) {
            await reload(batch.version, true);
            return;
          }
          throw error;
        }
      }),
    loadCategories: () =>
      run(async (scope, signal, current) => {
        const categories = await listCategories(scope.client, signal);
        if (current())
          setState(previous => ({
            ...previous,
            categories,
            message: undefined,
          }));
      }),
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
      if (updating.current) return;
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
