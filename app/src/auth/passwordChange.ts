import { ApiError } from '../api/client';
import { SessionManager } from './session';

export async function changePassword(
  manager: SessionManager,
  account: string,
  body: { oldPassword: string; newPassword: string },
  key: string,
) {
  if (manager.changeReceipt(account)) {
    throw new Error('上次改密结果尚未确认，请返回账户页查询');
  }
  const scope = manager.scope();
  const current = manager.version();
  // 先保存非秘密请求身份，保证进程中断后仍能查询。
  await manager.rememberChange(account, key);
  try {
    await scope.client.post('/auth/password/change', body, {
      signal: scope.signal,
      headers: { 'Idempotency-Key': key },
    });
  } catch (error) {
    if (error instanceof ApiError && [400, 429].includes(error.status ?? 0)) {
      await manager.clearChange(account, key);
    } else {
      manager.requireConfirmation(current);
    }
    throw error;
  }
  if (!scope.current()) {
    return;
  }
  // 已确认改密后，即使清理回执元数据失败，也必须退出已撤销的交互会话。
  try {
    await manager.clearChange(account, key);
  } finally {
    await manager.logout('密码已修改，请重新登录');
  }
}
