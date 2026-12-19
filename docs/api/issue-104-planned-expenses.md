# #104 计划支出与预算联动

关联 [#104](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/104)（US-605，EPIC-9）。规范以 [Spec 13](../specs/spec_13_计划支出与预算联动契约.md) 为准。本文记录 #104 的接口；计划接口、预算占用与提醒生成已随实现 MR 交付，与下列契约一致。

接口使用 `Authorization: Bearer <accessToken>`，带请求体时使用 `Content-Type: application/json`。成功响应为 `{ data }`，带 `Cache-Control: no-store`。资源归属取自当前会话。计划接口不接受额外的查询参数或请求体字段。

## 计划接口

下文的终态操作规则适用于尚未删除的计划。删除后修改、取消和转换的处理见 [#182 刷新与重试](issue-182-reminder-soft-delete.md#刷新与重试)。

| 方法与路径 | 请求 | 成功响应的 `data` |
| --- | --- | --- |
| `GET /planned-expenses` | 可选 `limit`（1～500，默认 200）与 `cursor` | `200`，`{ items: [计划], nextCursor }`，含终态，排除已删除项，按计划日、创建时间、ID 升序 |
| `POST /planned-expenses` | `{ id, name, amount, plannedOn, categoryId?, note? }` | 首次 `201`，同载荷重放 `200`，均返回首次创建的计划 |
| `PATCH /planned-expenses/:id` | `{ version, name?, amount?, plannedOn?, categoryId?, note? }` | `200`，修改后或安全重放时的计划 |
| `POST /planned-expenses/:id/convert` | `{ version, amount?, occurredOn?, categoryId?, note? }` | `200`，`{ planned, entry }`，转换后的计划和首次入账结果 |
| `DELETE /planned-expenses/:id` | 无请求体，版本放 `x-planned-expense-version` 请求头 | `200`，`{ canceled: true, version }` |
| [`POST /planned-expenses/:id/delete`](issue-182-reminder-soft-delete.md) | `{ version }` | `200`，`{ deleted: true, version }`，已转换的账目保持不变 |
| `POST /reminders/planned-expenses/evaluate` | 无 | `200`，`{ evaluated: true, created: n }`，`created` 为本次新增的有效事件数 |

`canceled` 与 `converted` 都是终态（[Spec 13 §5](../specs/spec_13_计划支出与预算联动契约.md#5-取消)），本批**不提供恢复入口**：取消后不能改回 `planned`，也不能再转换；撤销已入账的支出走账本删除。重复取消幂等，返回当前取消结果与版本；已转换的计划取消返回 `409 PLANNED_EXPENSE_STATE_CONFLICT`。

列表可能累积大量终态计划，客户端按 `nextCursor` 继续读取；`nextCursor` 为 `null` 表示已到末页。游标与排序键一一对应，只在本人数据范围内生效，非法游标返回 `400 VALIDATION_ERROR`。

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

计划 ID 按**账号**唯一，不同账号可以使用同一个 ID。创建重放始终返回首次成功的快照，后续修改不影响它；同 ID 异载荷返回 `409 IDEMPOTENCY_CONFLICT`。

修改、取消与转换使用列表返回的版本。修改可以用显式 `null` 清空分类或备注；终态上的修改返回 `409 PLANNED_EXPENSE_STATE_CONFLICT`，过期版本返回 `409 PLANNED_EXPENSE_VERSION_CONFLICT`。只有**最近一次实际修改**的完全匹配请求可以重放并返回当前快照；更早的请求即使载荷一致也是过期版本。当前版本的空操作返回 `200` 且不推进版本。

转换的 `occurredOn` 是账目实际业务日，省略时取原计划日；计划行保留原预计金额与日期。转换请求无需发送 `Idempotency-Key`，重试复用计划 ID、首次提交的版本及原载荷。转换指纹覆盖计划 ID、提交版本与各覆盖字段的值和出现状态：已转换后用同一载荷重放返回首次入账回执，异载荷返回 `409 IDEMPOTENCY_CONFLICT`，回执已清理且无法安全重建时返回 `409 IDEMPOTENCY_RESULT_UNAVAILABLE`。成功响应中的 `entry` 沿用 [Spec 03](../specs/spec_03_记账模型与写入契约.md) 的账目形状。重放、并发与回执边界见 [Spec 13 §4](../specs/spec_13_计划支出与预算联动契约.md#4-转为实际支出)。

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

用 `allocation` 字段展示占用及余量，用 `spent` 展示实际支出。周预算、旧客户端与 [#102 阈值提醒](issue-102-reminder-triggers.md) 继续使用实际支出口径。若响应有 `progress` 但缺少 `allocation`（旧服务、未授权或周查询），可继续显示实际支出进度，并在预算条上标明「计划占用暂不可用」——不能当成计划占用为零。零预算、计划改期、取消、同月及跨月转换的取值见 [Spec 13 §3](../specs/spec_13_计划支出与预算联动契约.md#3-月预算占用)。

## 提醒

- 通过 `GET/PUT /reminders/preferences` 读取和保存 `plannedExpenseLeadDays`（整数 0～30，默认 3）。请求保留 [#101](issue-101-reminders.md) 的完整偏好和版本语义。省略该字段保留当前值。若旧服务拒绝带新字段的请求，重读偏好后按实际能力更新界面。
- App 冷启动或恢复前台后先请求生成入口，再读取 `GET /reminders/pending`。生成失败仍读取待确认队列。
- 确认 `PUT /reminders/groups/planned_expense/confirmation` 与关闭浮层复用 [#101](issue-101-reminders.md) 的请求和响应。确认只结束提醒。若批次返回 `404 NOT_FOUND`，丢弃当前快照，重新读取队列，并等用户确认更新后的条目。纯 #101 ID 的批次沿用原有存储路径，不依赖新表。撤回和重放见 [Spec 13 §6](../specs/spec_13_计划支出与预算联动契约.md#6-到期提醒)。
- 待确认文案按**读取时**的业务日重算（「今天」「已逾期 N 天」），事件 ID 保持不变。

## 错误与部署

错误码、业务中断与恢复见 [Spec 13 §7](../specs/spec_13_计划支出与预算联动契约.md#7-错误与失败语义)。遇到 `409 IDEMPOTENCY_RESULT_UNAVAILABLE` 时引导核对账目。遇到 `503`、超时或断连时保留待确认写入及原请求。尚未接通接口时可完成表单及界面交互占位，只有服务端确认结果后才能展示保存成功。

授权、混合部署和回滚见 [Spec 13 §8](../specs/spec_13_计划支出与预算联动契约.md#8-高风险决定与发布) 与[运行手册](../runbooks/计划支出验证与恢复.md)（含上线探针、逐表授权排查、回滚时保留数据的顺序）。实现随 MR 提交真实 MySQL 与 App 全栈验收记录，覆盖 [Spec 13 §9](../specs/spec_13_计划支出与预算联动契约.md#9-验收与验证) 的相关场景。
