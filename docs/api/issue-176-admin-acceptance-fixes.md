# #176 管理端验收缺陷修复接口交接

对应 [#176](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/176)（J-04～J-07），所属 Epic #13。用户治理接口的完整契约以 [#105 交接](issue-105-admin-users.md) 为准；本页记录本次对外行为变化与兼容性说明。实现位于 [admin-users.ts](../../server/src/users/admin-users.ts)、[session.service.ts](../../server/src/auth/session.service.ts) 与 `admin/` 管理端。

## `GET /admin/users`：注册日期区间改为双端含当天

- `from`、`to` 均为 UTC 的 `YYYY-MM-DD`，**两端都包含当天**。
- `from == to` 合法（例如 `from=2026-12-10&to=2026-12-10` 返回 200，匹配该 UTC 自然日注册的账号）；仅 `from > to` 返回 400 / `ADMIN_USER_INVALID`。
- 管理端筛选标签同步为「注册截止日（含）」。
- 兼容性：这是既有的「`to` 不含」语义的变更。`to` 值现在会多包含截止日当天；唯一已知调用方是本仓库 `admin/` 管理端，已在本 MR 同步更新。

## `GET /admin/users/:id/audit`：游标分页与可读操作者

请求：`?before=<32 位小写十六进制游标>`（可选）。

响应由原数组改为分页对象：

```json
{
  "data": {
    "items": [
      {
        "id": "0123456789abcdef0123456789abcdef",
        "actorId": "fedcba9876543210fedcba9876543210",
        "actorAccount": "admin_one",
        "actorNickname": "管理员一号",
        "operation": "status",
        "changedFields": null,
        "enabled": false,
        "version": 1,
        "announcementId": null,
        "createdAt": "2026-12-10T09:00:00.000Z"
      }
    ],
    "nextBefore": null
  }
}
```

- 按 `createdAt`、`id` 倒序，每页最多 30 条；`nextBefore` 为下一页游标，`null` 表示末页。
- `actorAccount`、`actorNickname` 由服务端按当前账号资料解析；账号记录不存在时两者均为 `null`，`actorId` 始终保留。管理端优先显示「账号（昵称）」，无账号时回退显示 `actorId`。
- 目标不存在返回 404 / `NOT_FOUND`；无操作返回 `{ items: [], nextBefore: null }`；游标格式不符合 32 位小写十六进制（或日期格式非法）由 DTO 返回 400 / `VALIDATION_ERROR`；格式合法但游标不存在或属于其他目标返回 400 / `ADMIN_USER_INVALID`；未授权仍返回 401/403。
- 兼容性：响应形状由数组变为 `{ items, nextBefore }`，是管理接口的破坏性变更。唯一调用方是 `admin/` 管理端，已在本 MR 同步改为游标分页并接入「加载更多记录」。新管理端同时依赖 `/auth/me` 新增的 `account`、`nickname` 字段：服务端与管理端应同版一并发布；若必须分批，先发布服务端再发布管理端（更新前旧管理端的用户操作记录弹窗无法解析新分页形状），回退时同版回退。App 不调用该管理接口。

## `GET /auth/me`：增加可读身份字段

在既有 `userId` 外增加当前账号的 `account`、`nickname`（可为 `null`），手机号绑定开启时仍附加 `phoneBinding`。这是向后兼容的增量字段，App 忽略新增字段即可。管理端页头使用 `account`（有昵称时附加显示昵称），不再显示 32 位用户 ID。

失败语义：`/auth/me` 在会话无效时仍返回 401；读取账号资料失败时沿用鉴权存储故障的 503 / `SERVICE_UNAVAILABLE`，App 显示「暂时无法确认登录状态」并可重试，不涉及不可重放的写入步骤。

## 页面标题（J-07）

管理端 `index.html` 的默认标题改为通用的「管理后台 · 青禾记账」；登录后按当前页签动态设置 `document.title`：公告管理、用户管理、小禾密钥管理、备份与导出分别对应「<页签名> · 青禾记账」，退出登录恢复通用标题。

## 自测

`npm run preflight:server`（lint + 单元测试 + build）、`npm run preflight:admin`（lint + vitest + build + 产物校验）、`npm run preflight:db:groups -- migration accounts`（真实 MySQL 上覆盖同日筛选、`/auth/me` 可读字段与审计游标分页）。管理端人工验收记录见 MR 正文。
