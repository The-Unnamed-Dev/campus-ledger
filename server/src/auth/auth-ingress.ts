import type { INestApplication } from '@nestjs/common';
import { RegistrationGuard, type AuthHttpRequest } from './registration.controller.js';
import { LoginIngressGuard } from './session.controller.js';

export function installAuthIngress(app: INestApplication): void {
  let guard: RegistrationGuard;
  let loginGuard: LoginIngressGuard | undefined;
  try { guard = app.get(RegistrationGuard); }
  catch { return; } // 不含账号模块的最小测试应用无需安装。
  try { loginGuard = app.get(LoginIngressGuard); }
  catch { /* 精简测试应用可以不包含登录控制器。 */ }
  // configureApp 在 app.init/listen 之前调用，使限流和 no-store 先于 Nest JSON 解析器。
  app.use((req: AuthHttpRequest, res: { setHeader(name: string, value: string): unknown }, next: (error?: unknown) => void) => {
    let path: string;
    try { path = new URL(req.url, 'http://internal.invalid').pathname; }
    catch { next(); return; }
    if (/^\/auth\/phone\//i.test(path)) {
      res.setHeader('Cache-Control', 'no-store');
      next();
      return;
    }
    if (!/^\/auth\/(?:registration-challenges|register|dev-registration|password-reset-requests|password-resets|login|password\/change(?:-receipts\/[^/]+)?)\/?$/i.test(path)) { next(); return; }
    res.setHeader('Cache-Control', 'no-store');
    const selected = /^\/auth\/(?:login|password\/change(?:-receipts\/[^/]+)?)\/?$/i.test(path) ? loginGuard : guard;
    if (!selected) { next(); return; }
    const check = /^\/auth\/dev-registration\/?$/i.test(path)
      ? guard.checkDirectRequest(req) : selected.checkRequest(req);
    void check.then(() => next(), (error: unknown) => next(error));
  });
}
