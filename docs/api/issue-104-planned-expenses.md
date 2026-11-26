# #104 计划支出与预算联动

关联 [#104](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/104)（US-605，EPIC-9）与 [Spec 13](../specs/spec_13_计划支出与预算联动契约.md)。本文是先行接口契约：计划支出的登记、修改、取消、转为实际支出，以及它如何进入预算与提醒。实现与全栈验收由后续 MR 交付，届时更新本文的可用范围。

接口使用 `Authorization: Bearer <accessToken>`。带请求体时使用 `Content-Type: application/json`。成功响应为 `{ data }`，附带 `Cache-Control: no-store`。服务端使用会话账号作为所有者。

| 方法与路径 | 请求 | 成功响应的 `data` |
| --- | --- | --- |
| `GET /planned-expenses` | 无 | `200`，`{ items: [计划] }`，含已取消与已转换项，按计划日、创建时间、ID 升序 |
| `POST /planned-expenses` | `{ id, name, amount, plannedOn, categoryId?, note? }` | 首次 `201`，重放 `200`，均返回首次建立的计划 |
| `PATCH /planned-expenses/:id` | `{ version, name?, amount?, plannedOn?, categoryId?, note? }` | `200`，更新后的计划 |
| `POST /planned-expenses/:id/convert` | `{ version, amount?, plannedOn?, categoryId?, note? }` | `200`，`{ planned, entry }`：转换后的计划与生成的账目 |
| `DELETE /planned-expenses/:id` | 无请求体，版本放 `x-planned-expense-version` 请求头 | `200`，`{ canceled: true, version }` |
| `POST /reminders/planned-expenses/evaluate` | 无 | `200`，`{ evaluated: true, created: n }` |

字段约束见 [Spec 13 §2](../specs/spec_13_计划支出与预算联动契约.md#2-计划支出实体)。`amount` 使用两位小数的人民币元字符串。计划对象形如：

```json
{"id":"4b3a1c8d9e2f4a6b8c0d1e2f3a4b5c6d","name":"手办","amount":"299.00","plannedOn":"2026-11-28","categoryId":null,"note":null,"status":"planned","convertedEntryId":null,"version":1}
```

## 写入与幂等

1. **新建**必须提供客户端生成的 32 位小写十六进制 `id`。结果未知时用同一 ID 和原请求重试：同 ID 同规范化请求返回原创建快照（`200`），负载不同返回 `409 IDEMPOTENCY_CONFLICT`。
2. **修改**以 `version` 做乐观锁。同一预期版本与同一规范化请求的重放返回当前对象且不推进版本；其余过期版本返回 `409 PLANNED_EXPENSE_VERSION_CONFLICT`。
3. **取消**要求 `x-planned-expense-version` 请求头。已取消时返回当前版本、无副作用；已转换返回 `409 PLANNED_EXPENSE_STATE_CONFLICT`。
4. **转换**要求 `version`。只有 `planned` 可以转换；已转换的重放返回原账目且不产生副作用，已取消返回状态冲突。账目写入使用派生幂等键 `planned:<计划 ID>`，重复提交不会产生第二笔账目。

## 预算联动

1. `GET /budgets` 的 `progress` 新增 `planned`，`remaining`/`ratioBps`/`overBudget` 按 `spent + planned` 计算，见 [Spec 07 §4](../specs/spec_07_预算进度查询契约.md) 与 [Spec 13 §3](../specs/spec_13_计划支出与预算联动契约.md#3-预算占用口径)。
2. 计划日决定归属周期；改期即自动换月，客户端不需要触发任何重算。
3. 取消后 `planned` 立即减少；转换后 `planned` 减少、`spent` 增加、`remaining` 不变。**同一笔金额不会同时出现在两个口径里。**
4. 预算百分比阈值提醒仍只按实际支出触发，计划不会引起「预算已用 80%」这类告警。

## 提醒

- 生成窗口：`计划日 − plannedExpenseLeadDays ≤ 今天`，账号级提前量 `0～30`（默认 `3`），通过 `GET/PUT /reminders/preferences` 的 `plannedExpenseLeadDays` 读写。省略该字段表示保留现值。
- 读取 `GET /reminders/pending`、确认 `PUT /reminders/groups/planned_expense/confirmation` 与关闭浮层沿用 [#101 的请求与响应](issue-101-reminders.md)。**确认只结束提醒**，不改变计划状态、不生成账目。
- 改期、取消、转换都会撤回该计划未确认的提醒；已确认的事件保留为历史，不会重新入队。
- 确认请求可安全重试；快照失效返回 `404 NOT_FOUND` 时，客户端丢弃本地快照并重新拉取待确认列表。

## 错误

- `400 VALIDATION_ERROR`：字段、日期、金额、版本或计划 ID 格式有误。
- `401 AUTHENTICATION_FAILED`：按现有会话恢复流程处理。
- `404 NOT_FOUND`：计划不存在或不归属本账号；确认批次含无效事件 ID 时同样返回。
- `409 IDEMPOTENCY_CONFLICT`：同一创建 ID 的请求不同。
- `409 PLANNED_EXPENSE_VERSION_CONFLICT`：版本过期，重读后请用户核对。
- `409 PLANNED_EXPENSE_STATE_CONFLICT`：对已取消计划转换，或对已转换计划取消。
- `503 SERVICE_UNAVAILABLE`：数据库不可用或写入失败，整体未生效；可按原请求重试，创建重试沿用原 ID。

## 与记账的关系

转换时生成的账目遵循 [Spec 03](../specs/spec_03_记账模型与写入契约.md)：金额、分类、业务日与备注取转换请求（缺省取计划行），方向固定为支出。转换不修改任何既有账目；之后的编辑与删除走账目接口，计划行保留 `convertedEntryId` 作为历史线索。

## 部署与验证

授权、混合部署与回滚见 [Spec 13 §8](../specs/spec_13_计划支出与预算联动契约.md#8-高风险决定)。迁移新增 `planned_expenses` 表与 `reminder_preferences.planned_expense_lead_days`，按[数据库迁移手册](../runbooks/数据库迁移.md)逐表授予运行时账号 DML 权限后再接流量。

实现须在隔离 MySQL 上按 [Spec 13 §9](../specs/spec_13_计划支出与预算联动契约.md#9-验收与验证) 完成并发转换、改期与生成、事务失败回滚和预算一致性检查；App 全栈人工验收随实现 MR 记录。
