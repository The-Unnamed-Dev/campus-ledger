/**
 * 就绪探针超时。
 *
 * 单独一个类型而不是裸 Error：日志脱敏只保留错误码/类型名，
 * 裸 Error 会被压成「类型=Error」，与「连接被拒」等其它故障无法区分。
 * 有了稳定的 code，「探针超时」与「连不上」在日志里一眼可分。
 */
export class ReadyTimeoutError extends Error {
  readonly code = 'READY_TIMEOUT';

  constructor(timeoutMs: number) {
    super(`就绪探针超时（${timeoutMs}ms）`);
    this.name = 'ReadyTimeoutError';
  }
}
