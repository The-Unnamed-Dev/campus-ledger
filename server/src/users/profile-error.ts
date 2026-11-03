import { HttpException } from '@nestjs/common';

export const profileInvalid = () => new HttpException({ code: 'VALIDATION_ERROR', message: '请求参数校验失败' }, 400);
export const profileUnavailable = () => new HttpException('资料服务暂时不可用', 503);
export const profileConflict = () => new HttpException({ code: 'HTTP_ERROR', message: '资料版本已改变，请重新读取后编辑' }, 409);
export const profileMissing = () => new HttpException({ code: 'NOT_FOUND', message: '请求的资源不存在' }, 404);
