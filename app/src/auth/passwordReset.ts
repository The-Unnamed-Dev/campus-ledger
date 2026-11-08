import { ApiError } from '../api/client';
import { SessionManager } from './session';
import { ResetSecret } from './resetLink';

// 取消只结束页面所属操作，不代表服务端已经取消密码变更。
export class PasswordReset {
  private live = true;
  private operation?: ReturnType<SessionManager['beginPasswordWrite']>;
  constructor(private manager: SessionManager) {}
  cancel() {
    this.live = false;
    this.operation?.cancel();
  }
  async submit(
    body: ResetSecret & { password: string },
    key: string,
    completed: () => void = () => {},
  ) {
    const operation = this.manager.beginPasswordWrite('reset', key);
    const current = this.manager.version();
    this.operation = operation;
    try {
      await operation.ready;
      if (!this.live) {
        await operation.finish('rejected');
        return false;
      }
      await this.manager.publicClient().post('/auth/password-resets', body, {
        headers: { 'Idempotency-Key': key },
      });
    } catch (error) {
      await operation.finish(
        error instanceof ApiError && [400, 429].includes(error.status ?? 0)
          ? 'rejected'
          : 'unknown',
      );
      throw error;
    } finally {
      this.operation = undefined;
    }
    // 即使页面已关闭、epoch 已推进，也先停用被该操作撤销的原凭据。
    const showResult = this.live && current();
    try {
      if (showResult) {
        completed();
      }
    } finally {
      await operation.finish('success');
    }
    if (!showResult) {
      return false;
    }
    return true;
  }
}
