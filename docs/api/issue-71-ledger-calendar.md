# #71 月历日收支与筛选接口交接

关联 [#71](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/71)，EPIC-7 / #10，US-301、US-303。复用 [Spec 02](../specs/spec_02_账号认证与资料边界.md) 的会话、[Spec 03 §9](../specs/spec_03_记账模型与写入契约.md) 的业务日、筛选及精确合计，不新增契约决定。参数和响应见 [ledger-calendar.ts](../../server/src/ledger/ledger-calendar.ts)，SQL 见 [LedgerQueryService.calendar](../../server/src/ledger/ledger-query.service.ts)。本文对应本地候选实现，尚未合入发布。

## 可用能力与前置

新增受保护只读路由 `GET /ledger/calendar`。使用 `Authorization: Bearer <token>`；生产使用 HTTPS。复用既有鉴权、用户/日期索引、账目、编辑删除和数据库配置，无模型迁移或新增服务。响应禁止缓存。

此接口提供月历数据，前端日历页面需另外接入。原账单列表、详情和统计接口保持既有行为。点击日期的明细仍用 `GET /ledger/entries` 的分页，不将日历聚合当作完整账目列表。

## 查询参数

| 参数 | 格式 / 默认 |
|---|---|
| `month` | `YYYY-MM`，`1000-01` 至 `9999-12`；省略使用服务端 Asia/Shanghai 当前业务月 |
| `from` | 可选 `YYYY-MM-DD`，包含当天 |
| `to` | 可选 `YYYY-MM-DD`，不包含当天 |
| `direction` | `income` 或 `expense`；省略表示全部，不接受 `all` |

只接受上述原始 query 成员。未知、重复（含 URL 编码后的同名）、空值、前后空白、数组式参数及归属参数均拒绝；不接受非空 GET 请求体。`from` 与 `to` 同时提供时须 `from < to`。所有日期沿用业务日期范围，不支持 `10000-01-01`。

SQL 数据范围是显示月份与时间段的交集，再应用收支方向。合法但无交集是正常空结果，仍经过鉴权和数据库读取。`9999-12` 使用含上限的月界，不计算 10000 年；只查看最后一天时可传 `month=9999-12&from=9999-12-31` 并省略 `to`。

示例：

```text
GET /ledger/calendar?month=2026-12&from=2026-12-05&to=2026-12-06&direction=expense
Authorization: Bearer <token>
```

## 响应

成功为 HTTP 200 和既有 `data` 包装。以下合成示例仅摘录 5 日、6 日；实际 `days` 始终包含显示月的所有日期，按日期升序，最多 31 项。

```json
{
  "data": {
    "month": "2026-12",
    "filters": { "from": "2026-12-05", "to": "2026-12-06", "direction": "expense" },
    "totals": { "income": "0.00", "expense": "20.30", "balance": "-20.30" },
    "days": [
      { "date": "2026-12-05", "inRange": true, "income": "0.00", "expense": "20.30", "balance": "-20.30" },
      { "date": "2026-12-06", "inRange": false, "income": null, "expense": null, "balance": null }
    ]
  }
}
```

- `filters` 回显本次筛选，省略的项是 `null`。`totals` **仅表示显示月内筛选交集**，不是跨月范围的总计，也不是账户余额。
- 每日的 `income`、`expense`、`balance` 和 `totals` 中同名字段以元为单位，均为两位小数十进制字符串，`balance` 是筛选后收入减支出，可以为负。客户端不得转成浮点再计算权威合计。
- 范围内无账目的日期仍为 `inRange: true`，三个金额均为 `"0.00"`；筛选外为 `inRange: false`，金额均为 `null`。空月返回完整零额日历；无交集返回全部范围外日期与零合计。
- 单次 SQL 按 `occurred_on` 分组，只传回每日聚合；合计由同一批最多 31 行聚合精确相加，没有第二次合计查询。
- 单次响应一致；月份切换、点击日期、明细翻页及再次刷新是新请求，不承诺跨请求固定快照。编辑或删除后应刷新相关月历和明细。

当日明细示例：`GET /ledger/entries?from=2026-12-05&to=2026-12-06`，沿 `nextCursor` 完整翻页。默认不带方向，展示当日全部收支；若明细自身筛选方向，须明确展示条件。最后业务日可用 `from=9999-12-31` 省略 `to`，由业务日期上限限定。

## 失败与恢复

| HTTP / 机器码 | 情况与处理 |
|---|---|
| 400 `INVALID_REQUEST` | 未声明、重复、空或歧义参数、归属伪造、非空 GET 请求体。修正请求 |
| 400 `INVALID_BUSINESS_DATE` | 非法月份/日期、越界日期、起止相等或倒置。修正日期 |
| 400 `INVALID_DIRECTION` | 方向不是 income/expense。修正条件 |
| 401 `AUTHENTICATION_FAILED` | 未登录、会话过期/撤销、用户禁用。按现有登录态流程处理 |
| 503 `SERVICE_UNAVAILABLE` | 数据库不可用、SQL/结果异常或有界等待失败。展示错误，允许重新读取，不能当作成功零额 |

复用既有查询上限：SQL `MAX_EXECUTION_TIME(4000)`、事务 `timeout: 5000` / `maxWait: 1500`，驱动连接和 socket 等待由现有配置约束。这里没有新增部署参数，也不保证所有错误路径都在 5 秒内结束；客户端按既有驱动/socket 总等待预算设置超时。

接口是只读重查，无账务写入，不需要幂等键。旧版本没有该路由时返回 404，应按能力未提供处理，不显示为空月。验证操作及测试入口见[月历验证手册](../runbooks/月历收支查询验证.md)。
