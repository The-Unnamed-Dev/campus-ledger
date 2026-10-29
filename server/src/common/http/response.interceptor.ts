import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { map, type Observable } from 'rxjs';
import type { SuccessResponseBody } from '../errors/error-codes.js';

/**
 * 成功响应的统一包装：{ data: ... }。
 *
 * 204 不包装——规范要求无响应体，此时 Nest 自己会发空 body。
 */
@Injectable()
export class ResponseInterceptor implements NestInterceptor<unknown, unknown> {
  intercept(context: ExecutionContext, next: CallHandler<unknown>): Observable<unknown> {
    const response = context.switchToHttp().getResponse<{ statusCode: number }>();

    return next.handle().pipe(
      map((data: unknown): unknown => {
        if (response.statusCode === 204) {
          return undefined;
        }
        const body: SuccessResponseBody<unknown> = { data: data ?? null };
        return body;
      }),
    );
  }
}
