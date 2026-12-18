# #101 提醒设置与 App 内确认

关联 [#101](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/101) 与 [分组决策](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/101#note_52520)。

接口使用现有会话令牌，成功响应为 `{ data }`，附带 `Cache-Control: no-store`。服务端使用会话中的账号作为所有者。

| 方法与路径 | 请求 | 成功响应的 `data` |
| --- | --- | --- |
| `GET /reminders/preferences` | 无 | 提醒偏好 |
| `PUT /reminders/preferences` | 完整偏好及读取时取得的 `version` | 保存后的偏好 |
| `GET /reminders/pending` | 无 | `{ groups: [{ group, items: [{ id, title, detail }] }] }` |
| `PUT /reminders/groups/:group/confirmation` | `{ ids: string[] }`，每次最多提交本次浮层快照中的 500 个 ID | `{ confirmed: true }` |
| `PUT /reminders/groups/:group/deferral` | `{ businessDay: "YYYY-MM-DD", ids?: string[] }`，为点关闭/取消时的北京时间日期及可选本次快照 ID 列表 | `{ businessDay }` |

偏好字段为 `dailyLedgerEnabled`、`budgetEnabled`、`subscriptionEnabled`、`plannedExpenseEnabled`、`customBudgetPercent` 和 `version`。初始每日记账关闭，三类 App 内提醒开启，版本为 0。可选自定义阈值为 1 到 10000 的整数百分比，留空发送 `null`。80 和 100 为预设，重复输入归并到预设。`subscriptionLeadDays`（0～30，默认 3）由 [#103](issue-103-subscriptions.md) 增加：读取时返回，保存时可省略——省略表示保持当前值，旧版客户端因此不受影响。

分组值为 `week_budget`、`month_budget`、`subscription`、`planned_expense`。待确认接口省略空组、当前偏好关闭的组、当天推迟的条目（或旧客户端整组推迟的组）及不再生效的自定义预算阈值。自 [#181](issue-181-reminder-deferral.md) 起，推迟接口支持传入本次浮层事件 `ids`（1～500），仅推迟当前展示条目而不再屏蔽同日同组新建或新触发的提醒；省略 `ids` 时仍按旧版整组推迟以保持兼容。App 先在当前设备记录推迟，随后同步到同一账号。跨午夜重试旧请求保持当天队列可见。一次点击确认按快照分批提交，每批原子确认、可安全重试。展示后新到的条目仍待确认。

- `400 VALIDATION_ERROR` 表示字段、类型、日期、分组或确认、推迟的事件列表有误。
- `401 AUTHENTICATION_FAILED` 按现有会话恢复流程处理。
- `404 NOT_FOUND` 表示确认快照含当前组或账号以外的条目。整批状态保持原样。
- `409 REMINDER_PREFERENCE_CONFLICT` 提示重新读取设置。同值的重试返回当前设置。
- `503 SERVICE_UNAVAILABLE` 时保留原操作内容供重试。提醒加载失败时可继续记账。

## 后续接入

共用事件生产入口为服务端 `RemindersService.enqueue`，按账号、组和稳定的业务发生标识去重。预算触发使用周或月分组，标题和详情附上周期，百分比阈值传 `budgetPercent`，以便队列按当前配置筛选。创建预算事件的工作属于 #102，计划支出属于 #104。#103 续费事件的生成、存储及确认扩展见 [Spec 12](../specs/spec_12_订阅与续费提醒契约.md)。#102 可使用 Android「每日记账」通知渠道 `daily_ledger_reminder`，测试卡片使用独立的通知 ID。

## 部署与验证

迁移新增提醒表，随后由数据库维护者按[数据库迁移手册](../runbooks/数据库迁移.md)向运行时账号授予这些业务表的 DML 权限。服务回退时可保留新增表和已确认状态。提醒自动读取和写入与账务事务分开。

隔离 MySQL 验证入口为 `npm run preflight:db:groups -- migration reminders`。如需在模拟器复演，以本地夹具调用上述服务端生产入口创建待确认数据，并从「设置 → 提醒设置」验证偏好、Android 权限与测试卡片。
