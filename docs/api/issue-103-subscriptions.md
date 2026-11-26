# #103 订阅登记与续费提醒

关联 [#103](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/103)（US-604）与 [Spec 12](../specs/spec_12_订阅与续费提醒契约.md)。提醒的展示、确认与推迟沿用 [#101 接口](issue-101-reminders.md)，本文件只覆盖新增的订阅接口与该分组的生成入口。

接口使用现有会话令牌，成功响应为 `{ data }`，附带 `Cache-Control: no-store`。服务端使用会话中的账号作为所有者。

| 方法与路径 | 请求 | 成功响应的 `data` |
| --- | --- | --- |
| `GET /subscriptions` | 无 | `{ items: [订阅] }`，按续费日、创建时间升序 |
| `POST /subscriptions` | `{ id?, name, amount, cycle, nextRenewalOn, leadDays?, note? }` | 新建的订阅 |
| `PATCH /subscriptions/:id` | `{ version, name?, amount?, cycle?, nextRenewalOn?, leadDays?, note?, enabled? }` | 更新后的订阅 |
| `DELETE /subscriptions/:id` | 空请求体，版本放 `x-subscription-version` 请求头 | `{ canceled: true, version }` |
| `POST /reminders/subscription-reminders/evaluate` | 无 | `{ evaluated: true, created: n }` |

订阅对象字段为 `id`、`name`、`amount`（两位小数规范元文本）、`cycle`、`nextRenewalOn`、`leadDays`、`note`、`enabled`、`version`。`cycle` 取 `monthly`、`quarterly`、`yearly`；`leadDays` 为 `0`～`30` 的整数或 `null`（`null` 表示使用账号默认值）；`note` 为 `null` 或不超过 120 字符。

## 写入与幂等

1. **新建**由客户端生成 32 位小写十六进制 `id`。重放同一 `id` 且内容一致返回 `200` 与同一订阅；内容不一致返回 `409 IDEMPOTENCY_CONFLICT`。缺少 `id` 时由服务端生成，此时不承诺重放幂等。
2. **修改**以 `version` 做乐观锁。版本落后返回 `409 SUBSCRIPTION_VERSION_CONFLICT`；若当前版本已是期望版本加一且各字段与请求一致，按重放处理并返回当前值，不重复推进。
3. **停用**为软删除：置 `enabled=false` 并撤回未确认提醒，已确认历史保留。对已停用的订阅再次停用返回 `200`，不报错。
4. 新建、修改、停用与提醒重算在**同一事务**内完成；任一步失败整体回滚并返回 `503`，不会留下半成品。

## 提醒生成

`POST /reminders/subscription-reminders/evaluate` 按 [Spec 12](../specs/spec_12_订阅与续费提醒契约.md) §3 为「续费日减提前量不晚于今天」的启用订阅生成待确认事件，标识为 `subscription:<订阅 ID>:<续费日>`，重复调用不新增第二条。App 在前台恢复时调用，与预算预警的调用点相同。

- 生成只读订阅，不改订阅本身；不生成账目。
- 账号级开关 `subscriptionEnabled` 关闭时仍可调用，但不生成新事件。
- 同一批事件确认后，服务端按事件对应的续费日推进一个周期（月末与闰年钳位），版本递增。

## 错误

- `400 VALIDATION_ERROR`：字段、金额、周期、日期、提前量、备注或版本有误。
- `401 AUTHENTICATION_FAILED`：按现有会话恢复流程处理。
- `404 NOT_FOUND`：订阅不存在或不属于当前账号。
- `409 IDEMPOTENCY_CONFLICT` / `SUBSCRIPTION_VERSION_CONFLICT`：重放内容不一致或版本过期，需重新读取。
- `503 SERVICE_UNAVAILABLE`：事务结果不可确认，保留原操作内容供重试。

## 与提醒偏好的关系

`GET /reminders/preferences` 新增 `subscriptionLeadDays`（`0`～`30`，默认 `3`）。`PUT /reminders/preferences` 接受该字段；**未携带时保持当前值**，因此旧版客户端继续可用。该值仅在订阅自身 `leadDays` 为空时生效。

## 部署与验证

迁移新增 `subscriptions` 表，并为 `reminder_events` 增加可空 `subscription_id`、为 `reminder_preferences` 增加带默认值的 `subscription_lead_days`；均为向后兼容变更。运行时账号已具备库级 DML 权限，无需额外授权。回滚时保留新表与新列，旧版本服务不读写它们。

隔离 MySQL 入口：`npm run preflight:db:groups -- migration reminders`（覆盖新增表与增列在已填充库上的升级与回滚）。App 侧人工验收见 MR 记录。
