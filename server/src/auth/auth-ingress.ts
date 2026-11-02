import type { INestApplication } from '@nestjs/common';
import { RegistrationGuard, type AuthHttpRequest } from './registration.controller.js';

export function installAuthIngress(app: INestApplication): void {
  let guard: RegistrationGuard;
  try { guard = app.get(RegistrationGuard); }
  catch { return; } // 不含账号模块的最小测试应用无需安装。
  // configureApp 在 app.init/listen 之前调用，使限流和 no-store 先于 Nest JSON 解析器。
  app.use((req: AuthHttpRequest, res: { setHeader(name: string, value: string): unknown }, next: (error?: unknown) => void) => {
    let path: string;
    try { path = new URL(req.url, 'http://internal.invalid').pathname; }
    catch { next(); return; }
    if (!/^\/auth\/(?:registration-challenges|register)\/?$/i.test(path)) { next(); return; }
    res.setHeader('Cache-Control', 'no-store');
    void guard.checkRequest(req).then(() => next(), (error: unknown) => next(error));
  });
}
