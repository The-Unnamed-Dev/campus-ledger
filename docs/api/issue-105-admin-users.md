# #105 用户治理接口交接

本批提供管理台用户查询、启停、资料修改及操作记录，以及管理员账号的发放与收回。角色与会话沿用 [Spec 02](../specs/spec_02_账号认证与资料边界.md)，公告读取沿用 [#106 接口](issue-106-announcements.md)。

本批管理界面位于独立管理端 admin/ 的「用户管理」页签，沿用 #121 的会话，B 版布局同批交付。手动公告仍只面向全员，资料变更的定向公告由服务端自动生成。

## 查询与治理接口

- `GET /admin/users` 接受可选的账号前缀 `account`、精确用户 ID `id`、昵称子串 `nickname`、注册日期 `from`（含）、`to`（含当天）和分页 `before`，各条件取交集。日期为 UTC 的 `YYYY-MM-DD`；`from` 与 `to` 可取同一天；日期格式非法返回 400 / `VALIDATION_ERROR`，`from` 晚于 `to` 返回 400 / `ADMIN_USER_INVALID`。按注册时间、ID 倒序，每页最多 30 条，`nextBefore` 为 `null` 时结束。
- 列表**分页列出全部账户**（含管理员），每项包含 `id`、`account`、`role`、`enabled`、`securityVersion`、`online` 与资料字段。`online` 是**推导值**，不是存储字段：只要该账号存在任一仍可用于鉴权的会话即为 `true`，判据与鉴权本身共用同一函数（撤销、过期、超过 24 小时未使用、安全版本不一致、账号已停用都算离线）。
- 写操作只作用于 `role='user'` 的普通账号。目标是管理员或不存在时一律返回 404，避免管理员之间互相停用造成锁死。
- `PATCH /admin/users/:id/status` 传入 `enabled`（布尔值）和 `version`（当前 `securityVersion`）。停用时递增安全版本并在同一事务撤销旧会话。启用后可以重新登录，旧会话仍撤销。
- `PATCH /admin/users/:id/profile` 传入 `version`（当前资料版本，首次为 0）及允许修改的 `nickname`、`school`、`grade`。省略字段保持原值，`school`、`grade` 可为 `null`。更新沿用个人资料的版本与字段校验。资料变更、审计及定向公告同一事务提交，公告正文不包括资料值。
- `GET /admin/users/:id/audit?before=<cursor>` 返回 `{ items, nextBefore }`，按时间与记录 ID 倒序，每页最多 30 条；把上一页的 `nextBefore` 作为下一页的 `before`，`null` 表示末页。每项包含 `id`、`actorId`、`actorAccount`、`actorNickname`、`operation`、`changedFields`、`enabled`、`version`、`announcementId`、`createdAt`：`actorAccount` 与 `actorNickname` 是可读操作者信息，账号已不存在时为 `null`，前端回退显示 `actorId`。目标不存在返回 404；目标存在但没有操作时返回 `{ items: [], nextBefore: null }`；游标格式非法由 DTO 返回 400 / `VALIDATION_ERROR`，格式合法但游标不存在或不属于该目标返回 400 / `ADMIN_USER_INVALID`。
- `GET /auth/me` 在原有 `userId` 外返回当前账号的 `account` 与 `nickname`（可为 `null`），供管理端页头等界面展示可读身份而不必显示 32 位用户 ID；手机号绑定开启时仍附加 `phoneBinding`，见[手机号验证码接入](手机号验证码接入.md)。
- 写操作要求使用安全随机生成的 `Idempotency-Key`。网络中断或 503 时用原键与原请求重试；同一管理员同键同内容回放原结果，内容不同返回 409。服务端不在审计保存资料值或明文键。
- 无效会话返回 401，普通用户访问管理接口返回 403，非普通目标或不存在的目标返回 404，版本不一致返回 409；请求参数格式非法返回 400 / `VALIDATION_ERROR`，倒置日期区间或格式合法但无效的审计游标返回 400 / `ADMIN_USER_INVALID`。App 继续在主动打开公告栏时读取 `GET /announcements`，服务端按目标用户 ID 隔离。

## 管理员账号发放（脚本，非 HTTP）

公开注册接口只能创建 `role='user'`，携带 `role` 等提权字段一律 400。管理员账号只由开发者手动执行脚本发放与收回：

```cmd
npm --prefix server run admin:role -- grant <账号> --confirm <隔离库名> --reason <说明>
npm --prefix server run admin:role -- revoke <账号> --confirm <隔离库名>
```

- 护栏与联调账号初始化一致：只接受 `NODE_ENV` 为 `development`/`test`、`db:local` 生成的三条回环连接串、显式确认库名，且服务端产物齐全才执行；生产与演示环境拒绝运行。脚本不在服务启动、迁移、CI 或 preflight 路径上。
- 授予与收回在同一事务写入 `admin_role_audits`（只追加，无修改或删除路径），记录执行脚本的运维身份、目标账号与用户 ID、前后角色、安全版本、说明与时间。
- **收回会递增安全版本并撤销该账号全部会话**：管理权限不能等到下次登录才失效。授予不改安全版本，既有会话继续有效。
- 重复授予/收回是幂等的：角色已是目标值时不做任何修改，也不写审计；账号不存在时以退出码 2 明确失败。

## 迁移与回退

本批两次迁移都只新增表（`admin_user_audits`、`admin_role_audits`），不改动既有表或既有行，旧版本服务可在已迁移的库上继续运行。中断时遵循[迁移手册](../runbooks/数据库迁移.md)，先核对现有表和历史，不盲目重试。回退服务时保留新表、账号状态、角色变更与审计数据。

自测覆盖：`npm run preflight:server`（lint + 全量单元测试 + build）、`npm run preflight:db:groups -- migration accounts`（真实 MySQL 上的带数据升级、DDL 重跑、检索条件、在线状态、角色授予/收回与会话撤销）。管理页的人工验收记录见 MR 正文。

关联 [#105](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/105) 与 Epic #13。
