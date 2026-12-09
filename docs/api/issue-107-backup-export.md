# #107 受控备份与账户数据导出接口交接

所属 [EPIC-11 / #13](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/13)，关联 [#107 / US-902](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/107)。工程与安全边界见 [Spec 15](../specs/spec_15_受控备份与账户数据导出.md)，数据库迁移与运维恢复见 [Spec 01](../specs/spec_01_数据库迁移与恢复.md) 与[生产备份与迁移恢复手册](../runbooks/生产备份与迁移恢复.md)。

## 1. 鉴权与权限前置

- 所有 HTTP 端点均要求有效 Bearer 会话与 `users.role === 'admin'`：无效会话返回 `401 AUTHENTICATION_FAILED`，普通用户返回 `403 ADMIN_REQUIRED`。
- 除登录角色外，服务端在事务内复核 `admin_backup_permissions` 中的三项独立部署权限（初始全为 `false`）：`backup_read`、`backup_trigger`、`account_export`。
- 缺少对应细粒度权限的管理员访问对应资源端点、查看他人账户导出任务或下载已过期导出时，一律返回 `404 NOT_FOUND`，不泄漏资源存在性。
- 所有响应均带 `Cache-Control: no-store`，写请求体严格拒绝未声明字段（`400 VALIDATION_ERROR`）。
- 权限仅能由运维/开发者通过本地 CLI 脚本授予或收回，不提供 HTTP 提权接口：

```cmd
npm --prefix server run admin:backup-perm -- grant <账号> <backup_read|backup_trigger|account_export> --confirm <隔离库名> [--reason <说明>]
npm --prefix server run admin:backup-perm -- revoke <账号> <backup_read|backup_trigger|account_export> --confirm <隔离库名> [--reason <说明>]
```

## 2. 接口清单

### 2.1 查询能力与权限状态

- `GET /admin/backup-export/capabilities`（要求 `role === 'admin'`）
- 返回当前管理员的三项细粒度权限布尔值及后端受限 worker / 账户导出配置就绪状态：

```json
{
  "data": {
    "permissions": {
      "backupRead": true,
      "backupTrigger": false,
      "accountExport": true
    },
    "backupWorkerAvailable": true,
    "accountExportAvailable": true
  }
}
```

### 2.2 受控运维备份

| 方法及路径 | 所需权限 | 说明 |
| --- | --- | --- |
| `GET /admin/backups?before={cursor}` | `backup_read` | 分页查看受控备份任务列表（每页最多 30 条，倒序，`nextBefore` 为 `null` 结束） |
| `GET /admin/backups/{id}` | `backup_read` | 查看单个备份任务状态与脱敏摘要 |
| `POST /admin/backups` | `backup_trigger` | 发起受控备份申请；必填 `Idempotency-Key`（22–128 位 URL 安全字符）与 `{ "purpose": "..." }`（1–120 字符） |
| `GET /admin/backups/{id}/artifact` | `backup_read` | 流式下载已发布的加密备份集归档（不含明文、路径或私钥） |

备份任务视图字段：

```json
{
  "data": {
    "id": "0123456789abcdef0123456789abcdef",
    "actorId": "fedcba9876543210fedcba9876543210",
    "purpose": "第三期演示前停写留档",
    "state": "succeeded",
    "environment": "test",
    "recoveryPoint": "20261201T001500Z-73dbd8a00000",
    "manifestDigest": "<64-hex-sha256>",
    "artifactDigest": "<64-hex-sha256>",
    "artifactBytes": "40960",
    "reason": null,
    "createdAt": "2026-12-01T00:15:00.000Z",
    "startedAt": "2026-12-01T00:15:00.120Z",
    "finishedAt": "2026-12-01T00:15:12.400Z",
    "expiresAt": "2026-12-08T00:15:00.000Z"
  }
}
```

- `POST /admin/backups` 仅允许提交 `purpose`，不接受路径、命令或环境变量。
- worker 在 `async`（生产默认）模式下返回 `202`（`state: "running"`），后续读取列表、详情或下载前由服务端自动核对 `job-{id}.result.json` 与清单摘要并收敛为 `succeeded` 或 `failed`；`sync` 模式下返回 `201`（`succeeded`）；同 `Idempotency-Key` 同载荷重放统一返回 `200`。
- worker 未配置或停用时，发起与下载端点返回 `503 SERVICE_UNAVAILABLE`。
- Worker 明确失败时记录 `failed` 并返回 `503 SERVICE_UNAVAILABLE`。成功状态暂时无法写库时保留原任务供后续核对。结果文件缺失时，租约到期后按任务 ID 查找清单并验证归档。传输中断或未收到确认时同样返回 `503`，原任务继续等待 Worker 结果文件或租约到期。同键同载荷重试只返回原任务快照，同键异载荷返回 `409 IDEMPOTENCY_CONFLICT`。
- 下载只提供未到期、状态为 `succeeded` 且经清单和 SHA-256 校验的常规文件。到期后任务显示 `expired`，下载返回 `404`。成功下载返回 `application/x-tar`、`Content-Disposition: attachment; filename="{id}.tar"`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。

### 2.3 受控账户数据导出

| 方法及路径 | 所需权限 | 说明 |
| --- | --- | --- |
| `GET /admin/account-exports?before={cursor}` | `account_export` | 仅返回当前管理员本人发起的导出任务（每页最多 30 条，倒序） |
| `GET /admin/account-exports/{id}` | `account_export` | 查看本人发起的单个导出任务；不存在、属他人任务或无权限返回 `404` |
| `POST /admin/account-exports` | `account_export` | 锁定不可变 `targetUserId` 发起单账户导出；必填 `Idempotency-Key` |
| `GET /admin/account-exports/{id}/download` | `account_export` | 流式下载 AES-256-GCM 加密导出文件；完成起 24 小时后过期返回 `404` |

`POST /admin/account-exports` 请求体：

```json
{
  "targetUserId": "00112233445566778899aabbccddeeff",
  "purpose": "用户申诉核对2026年11月已入账明细",
  "startOn": "2026-11-01",
  "endOn": "2026-11-30"
}
```

- 窗口限制：`endOn >= startOn`，闭区间天数 `<= 366` 天，已入账活动记录 `<= 10,000` 条；超限返回 `422 EXPORT_LIMIT_EXCEEDED`。
- 每个操作者同时最多有 1 个在途（`pending` / `running`）账户导出任务，并发冲突返回 `409 REQUEST_IN_PROGRESS`。
- 加密文件解密后的 JSON 结构仅含：
  `{ schemaVersion: 1, exportId, targetUserId, startOn, endOn, currency: "CNY", generatedAt, recordCount, records: [{ occurredOn, direction, categoryName, amount }] }`，
  严格排除手机号、邮箱、密码、认证记录、头像、原始导入文件、删除墓碑、AI 对话与密钥及其他账户数据。
- 下载响应：`application/octet-stream`、`Content-Disposition: attachment; filename="{id}.enc"`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。超过 24 小时或已清理返回 `404 NOT_FOUND`；磁盘文件缺失或清单摘要校验失败返回 `503 SERVICE_UNAVAILABLE` 并记审计。

### 2.4 操作审计查询

- `GET /admin/backup-export/audit?before={cursor}`：要求至少具备一项备份/导出权限（否则 `404 NOT_FOUND`）。每页最多 50 条，`account_export` 范围仅返回当前操作者本人的导出审计，不含导出正文与密钥。

## 3. 错误码与重试语义

| HTTP 状态 | 错误码 | 触发场景与客户端处理 |
| --- | --- | --- |
| `401` | `AUTHENTICATION_FAILED` | 会话失效；管理端登出并保留待确认状态 |
| `403` | `ADMIN_REQUIRED` | 非管理员账号；管理端登出提示 |
| `404` | `NOT_FOUND` | 缺细粒度权限、任务不存在、非本人发起的导出、目标用户不存在或产物已过期 |
| `409` | `IDEMPOTENCY_CONFLICT` | 同键异载荷 |
| `409` | `REQUEST_IN_PROGRESS` | 同一操作者已有在途账户导出任务 |
| `422` | `EXPORT_LIMIT_EXCEEDED` | 日期窗口超过 366 天或记录超过 10,000 条，缩小范围后使用新键重发 |
| `503` | `SERVICE_UNAVAILABLE` | worker 缺失/锁冲突/超时、产物校验失败或数据库不可用；使用原键与原载荷重试或核对原任务 |

## 4. 迁移与回退

启用下载前按[验证与恢复手册](../runbooks/受控备份与账户导出验证.md)配置持久审计目录。审计回执无法预留时，下载在发出文件前返回 `503 SERVICE_UNAVAILABLE`。校验或传输的最终结果在数据库短暂不可用时由后台补记。

备份和账户导出下载在产物流完整结束、字节数与 `Content-Length` 一致且服务端 HTTP 响应完成后记录成功。传输中连接提前关闭记 `transfer_aborted`，产物流读取失败或长度不符记 `artifact_corrupted`。已开始发送的响应遇到这两类失败时中断连接。下载权限、路径、响应头和预发送校验失败的错误码保持原有契约，前端无需变更。

本次迁移仅新增 `admin_backup_permissions`、`backup_jobs`、`account_export_jobs`、`backup_export_audits` 四张表，不修改既有业务表或约束，旧服务可继续运行。回退时停用后台 worker、清理配置并下线对应管理端页签，既有定时备份与审计历史继续保留。
