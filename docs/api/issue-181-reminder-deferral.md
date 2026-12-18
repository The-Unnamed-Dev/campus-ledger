# #181 提醒按事件推迟

本批交付 [#181](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/181) 的后端部分，所属 [Epic #12](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/12)（US-601、603、604、605）。分组与确认见 [#101](issue-101-reminders.md)，事件生成和期次规则见 [#102](issue-102-reminder-triggers.md)、[Spec 12](../specs/spec_12_订阅与续费提醒契约.md) 和 [Spec 13](../specs/spec_13_计划支出与预算联动契约.md)。

## 联调前提

在隔离的 local 或 test 环境按[数据库迁移手册](../runbooks/数据库迁移.md)完成[迁移](../../server/prisma/migrations/20261218220000_reminder_event_deferrals/migration.sql)，核对[模型](../../server/prisma/schema.prisma)与既有表级权限后再启动新服务。不需要新增运行时授权。使用测试账号登录，启用对应提醒并生成至少两条同组待确认事件。

## 取消本次浮层中的提醒

所有请求沿用 `Authorization: Bearer <accessToken>`，账号取自会话。先从 `GET /reminders/pending` 取得 `data.groups[].group` 和同组的 `items[].id`。分组可以是 `week_budget`、`month_budget`、`subscription` 或 `planned_expense`。以下示例用虚构的计划提醒 ID，联调时换成实际事件 ID 和点击取消时的北京日期。

```http
PUT /reminders/groups/planned_expense/deferral HTTP/1.1
Authorization: Bearer <accessToken>
Content-Type: application/json

{"businessDay":"2026-12-10","ids":["bf155a4d0bb281a19a12817c9f8f0b22"]}
```

成功返回 HTTP 200，响应体如下。

```json
{"data":{"businessDay":"2026-12-10"}}
```

- `businessDay` 必填，格式为 `YYYY-MM-DD`。超过北京午夜后重试原日期仍返回 200，不影响新一天的队列。不要在重试时替换日期。
- 传入 `ids` 时，每批包含 1～500 个互不重复的 32 位小写十六进制事件 ID。超过 500 条按组拆批。每批在独立事务中处理，只推迟本人、同组、未确认的指定事件。已确认、已撤回、不存在或不属于该账号及分组的 ID 会被忽略，不影响批内有效 ID。
- 再查 `GET /reminders/pending`，当天已推迟的事件不返回，空组省略。同组其余事件和当天后续新增的事件仍可见。次日仍有效且未确认的事件恢复。取消不推进订阅期次，不改变确认状态。
- 省略 `ids` 仍按旧版整组推迟。同账号任一旧客户端已推迟整组时，新客户端当天也看不到该组。发送空数组会收到 400。

## 失败与回滚

| 响应 | 客户端处理 |
| --- | --- |
| `400 VALIDATION_ERROR` | 核对日期、分组、ID 格式、数量、重复或额外字段。未来日期会被拒绝。若旧服务拒绝 `ids`，停止循环上报，保留当天本地屏蔽，不能去掉 `ids` 重发。 |
| `401 AUTHENTICATION_FAILED` | 走会话恢复流程，只在原账号下同步。 |
| `503 SERVICE_UNAVAILABLE` 或断连 | 保留原分组、日期和 ID，恢复后按原批重试。已成功的批次可安全重放。 |

应用回滚时保留新增列和已有数据。旧服务忽略事件级推迟，其他设备可能再次看到当天取消的事件。恢复新服务后仍按保留的日期过滤，已确认事件不会重新入队。迁移中断时停止发布，按 [Spec 01](../specs/spec_01_数据库迁移与恢复.md) 核对实际结构、数据和迁移历史再恢复。

## 交付范围

后端包含[参数校验](../../server/src/reminders/reminder-input.ts)、[路由](../../server/src/reminders/reminders.controller.ts)、[推迟与队列过滤](../../server/src/reminders/reminders.service.ts)及[隔离 MySQL 验证](../../server/test/migration/reminders.mjs)。检查入口为 `npm run preflight:server` 和 `npm run preflight:db:groups -- migration reminders budget`。

客户端仍需交付「取消」按钮、遮罩和返回键处理、Keychain 按账号保存和合并、分批增量同步、旧服务降级、离线重启及 Android 全栈验收。
