import { ServiceUnavailableException } from '@nestjs/common';
import { ErrorCode } from './error-codes.js';

/**
 * 就绪失败专用异常。
 *
 * 为什么单独定义一个类型：异常出口对「就绪探针失败」只记一行日志（它会被高频调用，
 * 堆栈会把日志刷满）。如果用状态码 503 来判断，所有 503 都会被当成探针失败，
 * 依赖故障的真实原因与堆栈会一起消失，还会被误归因为「数据库不可用」。
 * 因此这里给出可信的标识，判定只看异常类型，不看状态码。
 */
export class NotReadyException extends ServiceUnavailableException {
  constructor() {
    super({ code: ErrorCode.NOT_READY, message: '数据库不可用，服务未就绪' });
    this.name = 'NotReadyException';
  }
}
