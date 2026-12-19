# #182 删除订阅与计划支出

本批交付 [#182](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/182) 的后端部分，所属 [Epic #12](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/12)（US-604、US-605）。[订阅停用与恢复](issue-103-subscriptions.md)和[取消计划](issue-104-planned-expenses.md)仍用原接口。删除后不能从客户端恢复。

## 联调与请求

在隔离的 local 或 test 环境先按[迁移手册](../runbooks/数据库迁移.md)部署[迁移](../../server/prisma/migrations/20261219090000_subscription_planned_expense_soft_delete/migration.sql)，核对[模型](../../server/prisma/schema.prisma)与原有权限，再启动新版服务。无需新增授权。发布和回滚顺序见[两模块切换步骤](../runbooks/订阅续费验证与恢复.md#6-订阅与计划支出删除的版本切换)。

使用测试账号登录，从对应列表取得本人记录的 `id` 和 `version`。以下两个独立示例均使用虚构 ID。ID 为 32 位小写十六进制字符。请求不带查询参数，JSON 正文仅含必填数字 `version`，取值为 1 至 2147483647 的整数。

```http
POST /subscriptions/11111111111111111111111111111111/delete HTTP/1.1
Authorization: Bearer <accessToken>
Content-Type: application/json

{"version":1}
```

```http
POST /planned-expenses/22222222222222222222222222222222/delete HTTP/1.1
Authorization: Bearer <accessToken>
Content-Type: application/json

{"version":1}
```

两个示例首次成功均为 HTTP 200，响应如下。

```json
{"data":{"deleted":true,"version":2}}
```

首次删除按当前版本校验，同事务递增一次版本并撤回仍有效的未确认提醒。已删除时提交不大于当前版本的合法版本号均返回当前删除结果，不再递增版本。

| 删除前 | 成功后应核对的结果 |
| --- | --- |
| 订阅启用中或已停用 | 订阅从列表消失，后续不再提醒。原已停用时间保留 |
| 计划为 `planned` | 取消计划，从计划日对应的月预算中释放占用，实际支出不变 |
| 计划为 `canceled` | 仅从列表移除，取消时间和预算不变 |
| 计划为 `converted` | 仅从列表移除，原账目、历史关联和实际支出不变 |

## 刷新与重试

- 成功后重新查询相应列表和 `GET /reminders/pending`。计划列表在分页前过滤已删行，`limit`、`cursor` 和 `nextCursor` 口径不变。删除计划后用 `x-budget-include-planned: true` 刷新对应月份的预算，查看 `progress.allocation`。
- 对已删除记录再编辑、停用、取消，或转换此前未转换的计划，合法请求返回 `404 NOT_FOUND`。用已撤回的提醒 ID 确认时整批返回 404，重新读取队列。已确认事件可按原 ID 重放，见 [Spec 12 第 4 节](../specs/spec_12_订阅与续费提醒契约.md#4-修改停用与确认) 和 [Spec 13 第 6 节](../specs/spec_13_计划支出与预算联动契约.md#6-到期提醒)。
- 创建重试仍按原 ID 和载荷返回首次快照。已转换计划用首次转换请求重试仍按 [Spec 13 第 4 节](../specs/spec_13_计划支出与预算联动契约.md#4-转为实际支出) 判定，返回首次转换的计划版本与账目回执。历史快照不能用于将记录重新插入列表。载荷冲突返回 `409 IDEMPOTENCY_CONFLICT`，结果无法安全重建返回 `409 IDEMPOTENCY_RESULT_UNAVAILABLE`，停止自动重试并核对账本。

| 删除失败 | 客户端处理 |
| --- | --- |
| `400 VALIDATION_ERROR` | 检查 ID、正文、版本和额外参数。不要把版本放在旧版取消请求头里 |
| `401 AUTHENTICATION_FAILED` | 恢复会话后仅对原账号继续操作 |
| `404 NOT_FOUND` 或旧服务没有路由 | 提示记录不存在或服务尚未支持删除，刷新列表，不显示删除成功 |
| `409 SUBSCRIPTION_VERSION_CONFLICT` 或 `409 PLANNED_EXPENSE_VERSION_CONFLICT` | 未删除时版本不匹配、版本已达上限无法递增，或已删除时传入未来版本。刷新列表，请用户核对，禁止自动改用新版本删除 |
| `503 SERVICE_UNAVAILABLE` 或断连 | 事务失败整体回滚，丢失响应也可能已经提交。保留原 ID 和版本，恢复后原样重试 |

## 数据范围与交付

[账户导出](../../server/src/backup-export/backup-export.service.ts)只查询日期范围内的账目，不包含订阅或计划行。已转换的实际支出仍按账目规则导出。[整库加密备份](../../deploy/db-backup/backup.sh)保留删除标记、历史行和幂等证据。列表删除不等同于清除个人数据。

实现见[订阅](../../server/src/subscriptions/subscriptions.service.ts)、[计划支出](../../server/src/planned-expenses/planned-expenses.service.ts)、[提醒](../../server/src/reminders/reminders.service.ts)和[月预算](../../server/src/budgets/budget-progress.ts)。[迁移恢复](../../server/test/migration/reminder-soft-delete.mjs)与[真实 HTTP 验证](../../server/test/migration/reminder-soft-delete-http.mjs)随 `npm run preflight:db:groups -- migration reminders budget` 执行。

后续前端批次仍需完成两页二次确认、防重入、刷新与断网重试、文案清理及 Android 全栈验收。
