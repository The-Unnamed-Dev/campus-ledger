# #106 公告接口交接

本页记录公告发布、发布记录、Android 公告栏和未读提示使用的接口。#105 资料变更自动生成的定向公告也由这里的 App 接口读取。

> **管理端归属与范围（#121 更新）**：管理界面已迁移为独立前端 `admin/`（[ADR-03](../adr/ADR_03_管理后台形态.md)），`server/` 不再返回管理页 HTML。**管理端手动发布只面向全员**：界面不提供可见范围选择，发布请求固定 `audience: "all"`，不提交 `account`。后端保留定向公告能力，供 #105 的资料变更流程自动写入，该能力不经管理端界面调用。下面的接口契约本身未变更。

- `GET /admin` 是管理端入口，响应与配置规则见 [ADR-03 §2.2](../adr/ADR_03_管理后台形态.md)。管理端登录使用现有的 `POST /auth/login`，通过 `GET /auth/me` 获取不可变用户 ID 及可读的账号/昵称（见 [#176 交接](issue-176-admin-acceptance-fixes.md)）。管理数据接口要求当前用户角色为 `admin`。令牌、待确认公告和幂等键仅保留在当前页面内存。同一管理员在该页面重新登录后可恢复原公告、用原键重试。其他账号登录时不会恢复该公告。刷新或关闭页面会清除待确认状态，遇到这种情况须先查阅发布记录再决定是否重新发布。
- `POST /admin/announcements` 要求 Bearer 与 `Idempotency-Key`（22–128 个 URL 安全字符）。JSON 示例为 `{"audience":"all","title":"维护通知","body":"周五 20:00 维护"}`。指定账号时使用 `"audience":"account","account":"alice"`。标题和正文去除首尾空白，分别最多 120、4000 个字符。
- 成功返回 201，`data` 含 `id,title,body,publishedAt,publisherId,targetId,targetAccount`。全员公告的目标字段为 null。相同管理员及幂等键重试同一内容返回原回执。键与内容不符返回 409。网络中断或 503 时使用原键与原内容重试。
- `GET /admin/announcements` 返回 `data: { items, nextBefore }`，含发布结果及其审计字段。`GET /announcements` 同格式，只返回全员及当前会话用户可见的定向公告，每项仅含 `id,title,body,publishedAt`。每页最多 50 条，倒序排列。将上一页的 `nextBefore` 作为下一页的 `before`，null 表示末页。客户端只在用户主动打开公告栏时调用读取接口。
- `GET /announcements/markers` 用于首页未读提示。要求 Bearer，与 App 列表使用同样的账号隔离、顺序和 `before` 分页，每项仅返回 `id,publishedAt`。两个 App 读取接口均返回 `Cache-Control: no-store`。标记接口失败时保留本次会话已知的首页红点状态，首页可继续使用。部署旧版本时，缺少标记接口的环境仍可主动打开公告栏。
- App 以北京时间为准，从读取时刻回溯三个自然月，目标月无对应日时取该月最后一天，包含截止时刻的公告。此规则同时用于红点和公告栏，服务端的历史记录与审计查询保持完整。点开单条公告时在本机按 API 环境及账号记录已读，未读公告标题显示红点。首页查到一条未读即可显示红点，只有近期范围内的可见公告均已读时才清除。
- 无效会话返回 401 / AUTHENTICATION_FAILED，普通用户访问管理接口返回 403 / ADMIN_REQUIRED。格式校验失败返回 400 / VALIDATION_ERROR，公告内容、目标账号或分页游标无效返回 400 / ANNOUNCEMENT_INVALID。键与内容冲突返回 409 / IDEMPOTENCY_CONFLICT。正文按纯文本显示。
- 管理端（`admin/`）登录时先用 `GET /auth/me` 确认身份，再通过 `GET /admin/announcements` 校验管理权限并读取首屏。普通账号的 `GET /auth/me` 成功，管理接口返回 `403 / ADMIN_REQUIRED`，管理端尝试撤销本次会话并留在登录页。发布审计字段 `publisherId`、`publishedAt` 由服务端生成。管理端实现的局部纪律见 [`admin/AGENTS.md`](../../admin/AGENTS.md)。
- #105 资料变更公告要写入同一公告存储，使用真实操作者和目标的不可变用户 ID。资料写入与公告应处于同一事务，复用原资料操作的幂等标识，避免跨 HTTP 写入出现部分成功。

关联 [#106](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/106) 与 Epic #13。鉴权沿用 [Spec 02](../specs/spec_02_账号认证与资料边界.md)。实现位于 [公告模块](../../server/src/announcements/announcements.ts)。

迁移只新增公告表。旧服务可继续在已迁移的库上运行。回退服务版本时保留公告数据，随后重新部署新版本可恢复读取。部署前按原迁移流程更新数据库与运行账号授权。

在隔离 MySQL 上执行 `npm run preflight:db:groups -- migration accounts`，覆盖带数据升级、DDL 重跑、有未完成记录时阻断重试，以及公告和会话的集成场景。

迁移中断后，暂停发布并由维护者核对 `20261122120000_announcements` 的迁移历史和 `SHOW CREATE TABLE announcements`。对照[版本化迁移 SQL](../../server/prisma/migrations/20261122120000_announcements/migration.sql) 核对表结构与索引，并确认已有账号及公告数据完整。DDL 已完成且没有未解决的失败记录时，可按原流程重跑。若存在未完成且未回滚的记录，普通部署会报 `P3009`。结构和数据均达到目标时，可由维护者按评审过的方案标记为已应用并复验迁移历史。若无法确认当前状态，按恢复手册从已验证的恢复点恢复，或采用评审过的前向修复方案，完成核对后再继续发布。见[数据库迁移手册](../runbooks/数据库迁移.md#7-需要保留数据的库)与 [Spec 01 §5](../specs/spec_01_数据库迁移与恢复.md#5-失败与恢复契约)。
