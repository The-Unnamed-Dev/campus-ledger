# #105 用户治理接口交接

本批提供管理台用户查询、启停、资料修改及操作记录。角色与会话沿用 [Spec 02](../specs/spec_02_账号认证与资料边界.md)，公告读取沿用 [#106 接口](issue-106-announcements.md)。

- GET /admin/users 接受可选的账号前缀 account、注册日期 from（含）、to（不含）和分页 before。日期为 UTC 的 YYYY-MM-DD。按注册时间、ID 倒序每页最多 30 条，nextBefore 为 null 时结束。只管理普通账号，响应包含启用状态、安全版本和必要的资料字段。
- PATCH /admin/users/:id/status 传入 enabled（布尔值）和 version（当前 securityVersion）。停用时递增安全版本并在同一事务撤销旧会话。启用后可以重新登录，旧会话仍撤销。
- PATCH /admin/users/:id/profile 传入 version（当前资料版本，首次为 0）及允许修改的 nickname、school、grade。省略字段保持原值，school、grade 可为 null。更新沿用个人资料的版本与字段校验。资料变更、审计及定向公告同一事务提交，公告正文不包括资料值。
- GET /admin/users/:id/audit 返回最近 30 条操作，记录操作者、时间、操作结果、所改字段名称和关联公告 ID。
- 写操作要求使用安全随机生成的 Idempotency-Key。网络中断或 503 时用原键与原请求重试；同一管理员同键同内容回放原结果，内容不同返回 409。服务端不在审计保存资料值或明文键。
- 无效会话返回 401，普通用户访问管理接口返回 403，非普通目标或不存在的目标返回 404，版本不一致返回 409。App 继续在主动打开公告栏时读取 GET /announcements，服务端按目标用户 ID 隔离。
- 迁移仅新增审计表。中断时遵循[迁移手册](../runbooks/数据库迁移.md)，先核对现有表和历史，不盲目重试。回退服务时保留新表、账号状态和审计数据。

关联 [#105](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/105) 与 Epic #13。
