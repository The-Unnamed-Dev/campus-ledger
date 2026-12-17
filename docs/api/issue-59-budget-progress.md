# 预算进度接口交接

后端 [#59](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/59)；前端接入 #61。字段、周期、取值和失败语义以 [Spec 07](../specs/spec_07_预算进度查询契约.md) 为准，预算设置与幂等写入见 [Spec 04](../specs/spec_04_周月预算设置契约.md)，清除预算（#175）见 [#175 交接](issue-175-budget-clear.md)。实现入口：[BudgetsController](../../server/src/budgets/budgets.controller.ts)、[BudgetsService](../../server/src/budgets/budgets.service.ts)。

## 能力与请求

使用真实登录会话，以 `Authorization: Bearer <accessToken>` 请求 `GET /budgets?period=month&start=2026-11-01`。只允许 `period`、`start`，不带请求体；归属由会话确定，不接受用户 ID。`start` 必须是周期起点，`end` 为不含在内的结束日期。该接口返回本人该周期的预算和有效支出；不提供分类预算、提醒或账本结余。环境及启动步骤见[预算验证手册](../runbooks/周月预算验证与恢复.md)。

成功示例（外层 `data` 与实际 HTTP 响应一致）：

```json
{
  "data": {
    "period": "month", "start": "2026-11-01", "end": "2026-12-01",
    "budget": { "amount": "1500.00", "version": 3 },
    "progress": { "spent": "420.50", "remaining": "1079.50", "ratioBps": 2803, "overBudget": false }
  }
}
```

金额为十进制字符串。`remaining` 可以为负；`ratioBps` 是万分比，直接除以 100 得到百分比，不要用浮点金额自行计算。未设置预算或预算为零时比例为 `null`；`overBudget` 区分用满和超支。字段边界、极大值与状态映射见 [Spec 07 §4–5](../specs/spec_07_预算进度查询契约.md)。

`PUT /budgets` 成功响应不含 `progress`。原有客户端可以忽略新增字段；新客户端须检查字段存在性，旧版本缺少 `progress` 时展示“进度不可用”，不能当作零支出。响应带 `Cache-Control: no-store`。

## 失败与联调

| 结果 | 处理 |
|---|---|
| `400 / VALIDATION_ERROR` | 检查参数、周期起点和请求体；超出全局大小限制的请求体可能先返回 `413 / HTTP_ERROR` |
| `401 / AUTHENTICATION_FAILED` | 会话无效，按登录流程处理 |
| `503 / SERVICE_UNAVAILABLE` | 展示进度暂不可用，可重试；不得显示零支出或伪造空预算 |

数据库等待的实测值和部署配置边界见 [Spec 07 §6](../specs/spec_07_预算进度查询契约.md)。不要把默认配置下的约 35 秒当作所有部署的硬上限；超时、取消或重试的客户端策略应按实际环境配置，并避免并发叠加重试。查询不改变预算或账目；正常鉴权仍会更新会话活动时间。

联调时至少核对未设置预算、有预算无支出、正常使用、用满、超支、零预算、仅收入和账户隔离；增加、编辑、删除账目后重查确认结果变化。前端占位期间不得用假数据显示进度，只有后端 `main` 已包含 #59 且实际响应包含 `progress` 后才切换为真实数据。分类维度、阈值提醒和通知不在本接口范围内。
