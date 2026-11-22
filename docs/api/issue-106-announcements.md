# #106 公告接口交接

本批交付公告管理页、发布与发布记录、App 按账号读取接口。Android 公告栏与 #105 资料变更接入由后续批次完成。本批关联 `Refs #106`。

- `GET /admin` 返回带有登录表单的管理页。登录使用现有的 POST /auth/login。管理数据接口要求当前用户角色为 `admin`。令牌仅保留在页面内存。
- `POST /admin/announcements` 要求 Bearer 与 `Idempotency-Key`（22–128 个 URL 安全字符）。JSON 示例为 `{"audience":"all","title":"维护通知","body":"周五 20:00 维护"}`。指定账号时使用 `"audience":"account","account":"alice"`。标题和正文去除首尾空白，分别最多 120、4000 个字符。
- 成功返回 201，`data` 含 `id,title,body,publishedAt,publisherId,targetId,targetAccount`。全员公告的目标字段为 null。相同管理员及幂等键重试同一内容返回原回执。键与内容不符返回 409。网络中断或 503 时使用原键与原内容重试。
- `GET /admin/announcements` 返回 `data: { items, nextBefore }`，含发布结果及其审计字段。`GET /announcements` 同格式，只返回全员及当前会话用户可见的定向公告，每项仅含 `id,title,body,publishedAt`。每页最多 50 条，倒序排列。将上一页的 `nextBefore` 作为下一页的 `before`，null 表示末页。客户端只在用户主动打开公告栏时调用读取接口。
- 无效会话返回 401 / AUTHENTICATION_FAILED，普通用户访问管理接口返回 403 / ADMIN_REQUIRED。格式校验失败返回 400 / VALIDATION_ERROR，公告内容、目标账号或分页游标无效返回 400 / ANNOUNCEMENT_INVALID。键与内容冲突返回 409 / IDEMPOTENCY_CONFLICT。正文按纯文本显示。
- #105 资料变更公告要写入同一公告存储，使用真实操作者和目标的不可变用户 ID。资料写入与公告应处于同一事务，复用原资料操作的幂等标识，避免跨 HTTP 写入出现部分成功。

关联 [#106](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/106) 与 Epic #13。鉴权沿用 [Spec 02](../specs/spec_02_账号认证与资料边界.md)。实现位于 [公告模块](../../server/src/announcements/announcements.ts)。

迁移只新增公告表。旧服务可继续在已迁移的库上运行。回退服务版本时保留公告数据，随后重新部署新版本可恢复读取。部署前按原迁移流程更新数据库与运行账号授权。
