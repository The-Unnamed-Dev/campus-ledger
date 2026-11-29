# #110 签到、积分账本及额度接口交接

交付 issue [#110](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/110)，所属 Epic [#96](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/96)，任务及连续统计关联 #111，AI 额度对接 #112。规则唯一来源为 [Spec 09](../specs/spec_09_签到积分与任务契约.md)，本地准备与启用见[操作手册](../runbooks/签到积分验证与恢复.md)。实现入口为 `server/src/engagement/`；客户端接入为 `app/src/engagement/` 和首页。

#110 按签到、积分账本及内部接口范围独立验收与关闭。真实问答接入后的额度及 AI 任务验收由 [#140（所属 #112）](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/140) 承接，见 [Spec 11 §6](../specs/spec_11_小禾消费问答契约.md#6-模型接入和上线前置)，不作为 #110 的关闭前置。

## 公开能力

全部路由要求既有 Bearer 会话，归属由服务端取得，响应禁止缓存。不接受客户端的用户 ID、余额、奖励或任务成功事件。

导入完成页按批次读取奖励结果，使用 [#111 批次奖励接口](issue-111-engagement-tasks.md#导入完成页的批次奖励)，不能用本页 summary 的当日完成状态判断原批是否获奖。

| 方法与路径 | 请求与返回 |
|---|---|
| `GET /engagement/summary` | 无参数、无请求体；返回业务日、服务端时间、下次重置时间、规则版本、统计起点、account、tasks、streak |
| `POST /engagement/check-ins` | `Idempotency-Key`；JSON `{ "businessDay": "2026-11-23", "rulesVersion": "points-v1" }`；成功 200 |
| `GET /engagement/points/entries?limit=20` | limit 为 1～100；后续页原样传回 nextCursor，不能修改或跨用户使用 |

summary 中的 `account` 为 `{ balance, reserved, available, version }`，积分量是十进制整数字符串，version 是非负整数；`tasks` 为 kind=`import|ai|checkin`、state=`incomplete|pending|completed` 及字符串 reward。`streak.currentDays` 是非负整数，`lastActivityDay` 为日期或 null。日期格式为 `YYYY-MM-DD`，时间为 UTC ISO 8601。

签到响应 data 示例：

```json
{
  "businessDay": "2026-11-23",
  "rulesVersion": "points-v1",
  "checkInId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "rewardEntryId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "granted": true,
  "reward": "20"
}
```

同键重放返回原结果，granted 不能用来判断“这次网络请求又发了一次奖励”。客户端恢复确认后重新读 summary。不同键重复签到返回原签到身份、granted=false 和 reward="0"。

流水返回 `{ items, nextCursor, snapshot }`。items 项为 id、sequence、businessDay、createdAt、reason、delta、balanceAfter；sequence、delta、balanceAfter 均为整数文本。初始 reason 包含 checkin、import、ai、ai_cost 和 streak；新增类型见 [#136 兑换接口交接](issue-136-game-exchanges.md)。snapshot 固定首次查询的账户版本、余额与最大流水序号；翻页期间的新流水不会混入该快照，刷新后取得新快照。nextCursor 为 null 表示结束。

## 失败与恢复

| HTTP / code | 客户端处理 |
|---|---|
| 400 / VALIDATION_ERROR、INVALID_IDEMPOTENCY_KEY | 修正非法输入；不能据此否定此前未知提交 |
| 401 / AUTHENTICATION_FAILED | 恢复同一账号后核对原操作，不能把原键移给其他用户 |
| 409 / BUSINESS_DAY_CHANGED、POINTS_RULES_CHANGED | 该新操作未执行；刷新后由用户重新签到 |
| 409 / IDEMPOTENCY_CONFLICT | 保留证据，不换键自动重做 |
| 409 / IDEMPOTENCY_RESULT_UNAVAILABLE | 成功证据不再能证明首次结果；核对流水，不重新执行原操作 |
| 409 / POINTS_INSUFFICIENT、POINTS_RESERVATION_EXPIRED | 供 #112 内部额度对接使用，不调用模型或提交迟到结果 |
| 503 / SERVICE_UNAVAILABLE | 未启用、授权配置不符、数据库失败或结果未知均不可伪报成功；保留原用户、键与载荷重试 |

## #112 服务端接入边界

从 EngagementModule 导出的 PointsService 使用 `reserveAnswer(identity, operationId)` 建立预留，返回 created、state、expiresAt 和 amount。只有 created=true 且 state=pending 的首次结果才能授权一次外部请求；created=false 时应读取原问答操作，不再次调用模型。#112 必须先持久化其问答操作和调用状态，以区分首次调用与恢复。

成功回答与 `settleAnswer(tx, identity, operationId)` 必须使用同一个 Prisma 事务，内部方法会再次复核会话和预留。失败使用 `releaseAnswer`；恢复任务会有界释放到期预留。模型网络调用禁止位于数据库事务中。

本分支不包含 #112 的模型服务、授权 UI 或回答持久化，首页问答入口继续保持不可用；不能用此内部接口或积分测试宣称真实 AI 联调完成。

## 评审修订的恢复行为

公开路径和响应字段不变。暂停开关、持久采集及管理账号角色预检见[操作手册](../runbooks/签到积分验证与恢复.md)。暂停新预留不影响已有预留的截止时间；回收分页在失败后继续推进，不因前 50 个异常预留阻塞后续账户。

旧签到回执返回 IDEMPOTENCY_RESULT_UNAVAILABLE 时保留原键。跨日后，用户完整读取流水并明确结束旧操作，客户端才把该证据归档到安全存储；结束不发请求，今天的签到需要另一次点击并使用新日/新键。网络超时等未知结果继续重试原操作，不开放自动换键。该行为不删除或修改服务端的历史回执、奖励身份或流水。
