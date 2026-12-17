# #178 服务端安全响应头与请求追踪说明

对应 [#178](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/178)（J-09、O-03、O-04）。实现位于 [request-id.ts](../../server/src/common/http/request-id.ts)、[bootstrap.ts](../../server/src/bootstrap.ts)、[all-exceptions.filter.ts](../../server/src/common/http/all-exceptions.filter.ts) 与 `deploy/` Nginx 部署模板。

## 对外接口影响评估

- **无业务请求或响应体变更**：本次不新增、删除或修改任何接口路径、DTO 或 `{ data }` / `{ error }` JSON 载荷结构；现有移动端与管理端接口契约保持完全向后兼容。
- **响应头变化（全站 HTTP 响应）**：
  1. **移除 `X-Powered-By`（O-03）**：NestJS/Express 装配阶段调用 `disable('x-powered-by')`，Nginx 代理层同时配置 `proxy_hide_header X-Powered-By;` 兜底。
  2. **新增 `X-Request-Id`（J-09）**：Nginx 入口生成 `$request_id` 并通过 `proxy_set_header X-Request-Id $request_id;` 透传给后端，对外统一由 Nginx 输出唯一 `X-Request-Id` 响应头，同时记录至 Nginx 访问日志（`campus_ledger_main` 格式 `request_id=...`）；服务端直连或单测场景下，若入站 `X-Request-Id` 满足 `^[A-Za-z0-9._-]{8,64}$` 则原样透传，否则自动生成 32 位十六进制随机 ID。服务端单行访问日志（`HttpRequest`）与 5xx 异常日志（`AllExceptionsFilter`）均以 `[req=<id>]` 前缀关联，且访问日志自动剥离 query 参数并经 `redactSensitive` 脱敏。
  3. **HSTS 与 CSP（O-04）**：HTTPS 站点统一输出 `Strict-Transport-Security: max-age=31536000`；仓库模板中的管理端 SPA 入口（`/admin-console/`）输出兼容 Ant Design 6 CSS-in-JS 与 Blob 导出的同源 CSP（`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`），API 路由与 `/admin-console/assets/` 输出 `default-src 'none'; frame-ancestors 'none'`。生产主机独有的静态下载页 `/download/` 按运维手册保留同源 CSP、HSTS 与 `X-Request-Id`。

## 前端与联调影响

- 移动端与管理端无需调整请求构造或响应解析代码；排查线上问题时可直接读取响应头 `X-Request-Id`，在服务端日志（`[req=<id>]`）与 Nginx 访问日志（`request_id=<id>`）中一比一检索定位。

## 自测

- 服务端：`npm run preflight:server`（含 `server/test/security-headers.spec.ts`）；
- 部署模板：`npm run test:tooling`（含 `scripts/test/admin-nginx-config.test.mjs`）；
- 线上验证：`deploy/ecs-test/check-security-headers.sh`、`deploy/ecs-test/check-admin-static.sh` 与真实浏览器控制台 0 CSP 报错验证。
