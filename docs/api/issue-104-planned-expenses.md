# #104 计划支出与预算联动

关联 [#104](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/104)（US-605，EPIC-9）。规范以 [Spec 13](../specs/spec_13_计划支出与预算联动契约.md) 为准。本文记录先行接口契约，接口可用性和全栈验收由实现 MR 交付。

接口使用 `Authorization: Bearer <accessToken>`，带请求体时使用 `Content-Type: application/json`。成功响应为 `{ data }`，带 `Cache-Control: no-store`。资源归属取自当前会话。计划接口不接受额外的查询参数或请求体字段。

## 计划接口

| 方法与路径 | 请求 | 成功响应的 `data` |
| --- | --- | --- |
| `GET /planned-expenses` | 无 | `200`，`{ items: [计划] }`，含终态，按计划日、创建时间、ID 升序 |
| `POST /planned-expenses` | `{ id, name, amount, plannedOn, categoryId?, note? }` | 首次 `201`，同载荷重放 `200`，均返回首次创建的计划 |
| `PATCH /planned-expenses/:id` | `{ version, name?, amount?, plannedOn?, categoryId?, note? }` | `200`，修改后或安全重放时的计划 |
| `POST /planned-expenses/:id/convert` | `{ version, amount?, occurredOn?, categoryId?, note? }` | `200`，`{ planned, entry }`，转换后的计划和首次入账结果 |
| `DELETE /planned-expenses/:id` | 无请求体，版本放 `x-planned-expense-version` 请求头 | `200`，`{ canceled: true, version }` |
| `POST /reminders/planned-expenses/evaluate` | 无 | `200`，`{ evaluated: true, created: n }`，`created` 为本次新增的有效事件数 |

计划对象示例，字段规则见 [Spec 13 §2](../specs/spec_13_计划支出与预算联动契约.md#2-计划支出实体)。

```json
{
  "id": "4b3a1c8d9e2f4a6b8c0d1e2f3a4b5c6d",
  "name": "手办",
  "amount": "299.00",
  "plannedOn": "2026-11-28",
  "categoryId": null,
  "note": null,
  "status": "planned",
  "convertedEntryId": null,
  "version": 1
}
```

创建结果未知时保留原 ID 与请求。修改、取消与转换使用列表返回的版本。修改和转换可以用显式 `null` 清空分类或备注。转换的 `occurredOn` 是账目实际业务日，省略时取原计划日。转换请求无需发送 `Idempotency-Key`，重试复用计划 ID、首次提交的版本及原载荷。成功响应中的 `entry` 沿用 [Spec 03](../specs/spec_03_记账模型与写入契约.md) 的账目形状。重放、并发与回执边界见 [Spec 13 §4](../specs/spec_13_计划支出与预算联动契约.md#4-转为实际支出)。

## 月预算

新 App 通过 `GET /budgets?period=month&start=2026-11-01` 和请求头 `x-budget-include-planned: true` 请求计划占用。示例为 ¥1500 预算、¥420.50 实际支出及 ¥299 计划合计，以下为响应中的 `progress`。

```json
{
  "spent": "420.50",
  "remaining": "1079.50",
  "ratioBps": 2803,
  "overBudget": false,
  "allocation": {
    "planned": "299.00",
    "remaining": "780.50",
    "ratioBps": 4796,
    "overBudget": false
  }
}
```

用 `allocation` 字段展示占用及余量，用 `spent` 展示实际支出。周预算、旧客户端与 [#102 阈值提醒](issue-102-reminder-triggers.md) 继续使用实际支出口径。若响应有 `progress` 但缺少 `allocation`，可继续显示实际支出进度并提示计划占用暂不可用。零预算、计划改期、取消、同月及跨月转换的取值见 [Spec 13 §3](../specs/spec_13_计划支出与预算联动契约.md#3-月预算占用)。

## 提醒

- 通过 `GET/PUT /reminders/preferences` 读取和保存 `plannedExpenseLeadDays`。请求保留 [#101](issue-101-reminders.md) 的完整偏好和版本语义。省略新增字段保留该值。若旧服务拒绝带新字段的请求，重读偏好后按实际能力更新界面。
- App 冷启动或恢复前台后先请求生成入口，再读取 `GET /reminders/pending`。生成失败仍读取待确认队列。
- 确认 `PUT /reminders/groups/planned_expense/confirmation` 与关闭浮层复用 [#101](issue-101-reminders.md) 的请求和响应。确认只结束提醒。若批次返回 `404 NOT_FOUND`，丢弃当前快照，重新读取队列，并等用户确认更新后的条目。撤回和重放见 [Spec 13 §6](../specs/spec_13_计划支出与预算联动契约.md#6-到期提醒)。

## 错误与部署

错误码、业务中断与恢复见 [Spec 13 §7](../specs/spec_13_计划支出与预算联动契约.md#7-错误与失败语义)。遇到 `409 IDEMPOTENCY_RESULT_UNAVAILABLE` 时引导核对账目。遇到 `503`、超时或断连时保留待确认写入及原请求。尚未接通接口时可完成表单及界面交互占位，只有服务端确认结果后才能展示保存成功。

授权、混合部署和回滚见 [Spec 13 §8](../specs/spec_13_计划支出与预算联动契约.md#8-高风险决定与发布)。实现随 MR 提交真实 MySQL 和 App 全栈验收记录，覆盖 [Spec 13 §9](../specs/spec_13_计划支出与预算联动契约.md#9-验收与验证) 的相关场景。
