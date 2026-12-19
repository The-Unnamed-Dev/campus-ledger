# #103 订阅登记与续费提醒

关联 [#103](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/103)（US-604）与 [Spec 12](../specs/spec_12_订阅与续费提醒契约.md)。接口已随实现 MR 交付，可用范围与联调入口如下。运行时账号需对 `subscriptions` 与 `subscription_reminder_events` 有逐表 DML 权限，否则接口统一返回 `503`。

接口使用 `Authorization: Bearer <accessToken>`。带请求体时使用 `Content-Type: application/json`。成功响应为 `{ data }`，附带 `Cache-Control: no-store`。服务端使用会话账号作为所有者。

| 方法与路径 | 请求 | 成功响应的 `data` |
| --- | --- | --- |
| `GET /subscriptions` | 无 | `200`，`{ items: [订阅] }`，含已停用项，排除已删除项，无分页，按续费日、创建时间、ID 升序 |
| `POST /subscriptions` | `{ id, name, amount, cycle, nextRenewalOn, leadDays?, note? }` | 首次 `201`，重放 `200`，均返回首次建立的订阅 |
| `PATCH /subscriptions/:id` | `{ version, name?, amount?, cycle?, nextRenewalOn?, leadDays?, note?, enabled? }` | `200`，更新后的订阅 |
| `DELETE /subscriptions/:id` | 无请求体，版本放 `x-subscription-version` 请求头 | `200`，`{ canceled: true, version }` |
| [`POST /subscriptions/:id/delete`](issue-182-reminder-soft-delete.md) | `{ version }` | `200`，`{ deleted: true, version }`，删除后不可恢复提醒 |
| `POST /reminders/subscription-reminders/evaluate` | 无 | `200`，`{ evaluated: true, created: n }`，`n` 为本次新入队的期次数 |

字段约束见 [Spec 12 §2](../specs/spec_12_订阅与续费提醒契约.md#2-订阅实体)。`amount` 使用两位小数的人民币元字符串。新建时省略 `leadDays` 或 `note` 等同于 `null`，默认启用。修改时省略字段表示保留原值，显式 `null` 分别表示恢复账号默认提前量或清除备注。

新建示例的请求体和首次响应如下。

```json
{"id":"bf155a4d0bb241a19a12817c9f8f0b22","name":"示例会员","amount":"18.00","cycle":"monthly","nextRenewalOn":"2026-12-15"}
```

```json
{"data":{"id":"bf155a4d0bb241a19a12817c9f8f0b22","name":"示例会员","amount":"18.00","cycle":"monthly","nextRenewalOn":"2026-12-15","leadDays":null,"note":null,"enabled":true,"version":1}}
```

修改提前量可提交 `{"version":1,"leadDays":7}`，停用已更新的订阅时发送 `x-subscription-version: 2`。重新启用通过 `PATCH` 的 `enabled: true` 完成，返回值包含按契约计算出的实际续费日。

## 写入与幂等

1. **新建**必须提供客户端生成的 32 位小写十六进制 `id`。结果未知时用同一 ID 和原请求重试。账号内同 ID 的规范化请求匹配时返回原创建快照，如需当前状态则读取列表。负载不同返回 `409 IDEMPOTENCY_CONFLICT`。
2. **修改**以 `version` 做乐观锁。若上一笔修改确由同一预期版本及同一规范化请求提交，且订阅版本此后未变化，重试返回该修改的结果。其余过期版本返回 `409 SUBSCRIPTION_VERSION_CONFLICT`。续费日期限制见 [Spec 12 §4](../specs/spec_12_订阅与续费提醒契约.md#4-修改停用与确认)。
3. **停用**要求合法的版本请求头。已停用时返回当前版本，无副作用。仍启用时必须匹配当前版本，因此过期的停用请求无法撤销随后发生的重新启用。改期、停用、恢复启用的队列规则见同一节。

## 提醒生成

`POST /reminders/subscription-reminders/evaluate` 按 [Spec 12 §3](../specs/spec_12_订阅与续费提醒契约.md#3-提醒生成) 检查生成窗口。App 冷启动或恢复前台后，先在可展示提醒时检查，再读待确认列表。检查失败时仍读列表。

- 读取 `GET /reminders/pending`、确认 `PUT /reminders/groups/subscription/confirmation` 和关闭浮层仍用 [#101 的请求与响应](issue-101-reminders.md)。续费确认新增 [Spec 12 §4](../specs/spec_12_订阅与续费提醒契约.md#4-修改停用与确认) 的日期推进和过期快照处理。
- 确认返回 `404 NOT_FOUND` 时，丢弃本地快照并重新拉取待确认列表。仍有可展示条目时显示新的浮层，等待用户再次点击确认。刷新失败时提示重试刷新。网络失败或 `503` 则可按原 ID 重试确认。未支持主动刷新快照的旧 App 可重新打开应用以获取当前队列。

## 错误

- `400 VALIDATION_ERROR` 表示请求字段、日期格式、金额、提前量或版本有误，含新建缺少 ID。
- `401 AUTHENTICATION_FAILED` 按现有会话恢复流程处理。
- `404 NOT_FOUND` 表示订阅不存在、不归属本账号、修改或停用已删除的订阅，或确认快照中含无效事件 ID。确认走上面的刷新流程。
- `409 IDEMPOTENCY_CONFLICT` 表示同一创建 ID 的请求不同。核对原请求后再重试。确需新建另一条订阅时使用新 ID。
- `409 SUBSCRIPTION_VERSION_CONFLICT` 表示版本过期。重读订阅后请用户核对输入。
- `409 SUBSCRIPTION_RENEWAL_DATE_CONFLICT` 表示续费日不晚于最近已确认的日期，或恢复时已无可表示期次。提示更正日期，保留原状态。
- 收到 `503 SERVICE_UNAVAILABLE` 或响应丢失时，保留原操作内容重试，创建重试沿用原 ID。

## 与提醒偏好的关系

`GET /reminders/preferences` 新增 `subscriptionLeadDays`（`0`～`30`，默认 `3`）。`PUT /reminders/preferences` 在 #101 完整偏好和版本外接受该可选字段，省略时保留现值。该值只对 `leadDays=null` 的订阅生效。其变化按 [Spec 12 §3](../specs/spec_12_订阅与续费提醒契约.md#3-提醒生成) 处理既有事件，沿用偏好版本冲突规则。

连接旧服务时，若 GET 缺少 `subscriptionLeadDays`，客户端按默认 `3` 兜底展示，整页读取不因此失败，原有开关保持可用；保存时再按用户填写的值回写。混合部署发生写入失败时先重读偏好，保留用户尚未保存的提前量。新接口在旧服务上不可用时，App 仍可使用既有提醒功能。

## 部署与验证

授权、混合部署和回滚按 [Spec 12 §5](../specs/spec_12_订阅与续费提醒契约.md#5-高风险决定) 执行。迁移后由数据库维护者逐表补齐新增表所需的 DML 权限，再启动或切换新服务。操作入口见[数据库迁移手册](../runbooks/数据库迁移.md)。

实现已交付并在隔离 MySQL 按 [Spec 12 §7](../specs/spec_12_订阅与续费提醒契约.md#7-验收与验证) 完成验证，可从 `npm run preflight:db:groups -- migration reminders` 进入相关套件。Android 全栈人工验收的环境、产品依据与结果见[订阅续费验证与恢复](../runbooks/订阅续费验证与恢复.md)。
