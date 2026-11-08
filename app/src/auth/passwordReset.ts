import { ApiError } from '../api/client';
import { SessionManager } from './session';
import { ResetSecret } from './resetLink';

// 取消只结束页面所属操作，不代表服务端已经取消密码变更。
export class PasswordReset {
  private live = true;
  private pending = false;
  private current = () => false;
  constructor(private manager: SessionManager) {}
  cancel() {
    this.live = false;
    if (this.pending) {
      this.manager.requireConfirmation(this.current);
    }
  }
  async submit(
    body: ResetSecret & { password: string },
    key: string,
    completed: () => void = () => {},
  ) {
    this.current = this.manager.version();
    const current = this.current;
    this.pending = true;
    try {
      await this.manager.publicClient().post('/auth/password-resets', body, {
        headers: { 'Idempotency-Key': key },
      });
    } catch (error) {
      if (
        !(error instanceof ApiError && [400, 429].includes(error.status ?? 0))
      ) {
        this.manager.requireConfirmation(current);
      }
      throw error;
    } finally {
      this.pending = false;
    }
    if (!this.live || !current()) {
      return false;
    }
    completed();
    await this.manager.logout('密码已重置，请重新登录');
    return true;
  }
}
