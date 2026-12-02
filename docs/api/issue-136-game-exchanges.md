# 校园青禾币兑换积分

交付对应 [#136](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/136)。规则依据 [Spec 10 §9–13](../specs/spec_10_青禾校园契约.md#9-青禾币兑换积分) 与 [Spec 09](../specs/spec_09_签到积分与任务契约.md)。

## 请求与响应

使用本人会话调用 `POST /game/exchanges`，携带 `Content-Type: application/json` 和本次确认专用的 `Idempotency-Key`。请求示例为 `{"points":1}`。数量为正整数，没有用户、日期或汇率字段。成功返回 HTTP 200，`data` 包含 `points`、`coinsSpent`、`weekRemaining` 和 [校园快照](issue-127-game-campus.md)。返回的快照与回执对应首次操作，重试旧请求后应刷新当前校园及积分。积分流水的 `reason` 为 `campus_exchange`。校园快照的 `exchange` 同时提供 `available` 与 `weekRemaining`，客户端从钱包余额和周剩余额度计算当前可选数量。

以下是 `campus-v1` 回执示例，初始钱包有 200 青禾币且本周首次兑换。当前版本和周额度变更见 [#155 接口交接](issue-155-game-empty-building-production.md)。

```json
{
  "data": {
    "points": 1,
    "coinsSpent": 100,
    "weekRemaining": 19,
    "campus": {
      "rulesVersion": "campus-v1",
      "businessDay": "2026-11-29",
      "serverNow": "2026-11-29T07:12:00.000Z",
      "season": "2026-11",
      "seasonScore": 0,
      "coins": 100,
      "vault": { "amount": 0, "cap": 1000 },
      "land": { "columns": 5, "rows": 6 },
      "buildings": [],
      "citizens": [],
      "quota": { "used": 0, "limit": 5 },
      "weather": null,
      "streakDays": 0,
      "exchange": { "available": true, "weekRemaining": 19 },
      "settledSeason": null
    }
  }
}
```

| 状态 | 错误码 | 客户端处理 |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` / `INVALID_IDEMPOTENCY_KEY` | 提示输入问题 |
| 409 | `GAME_COINS_INSUFFICIENT` / `GAME_EXCHANGE_LIMIT` | 本次拒绝且未扣币，刷新余额和额度 |
| 409 | `IDEMPOTENCY_CONFLICT` | 原键与当前操作不符，提示核对 |
| 409 | `IDEMPOTENCY_RESULT_UNAVAILABLE` | 操作已处理且仍可去重，回执已到期，核对余额与积分流水 |
| 503 | `GAME_EXCHANGE_UNAVAILABLE` | 积分能力未就绪，本次拒绝且未扣币 |
| 503 | `GAME_UNAVAILABLE` / `SERVICE_UNAVAILABLE` | 保留原键和载荷；网络失败、超时也走原操作恢复 |

部署先应用兼容迁移，为运行账号给新表授予 SELECT、INSERT，再升级服务。保留 [积分启用与角色预检](../runbooks/签到积分验证与恢复.md) 的设置。开放兑换前分发支持 `campus_exchange` 的 App。升级前的 App 会拒绝包含该流水类型的分页响应，同一账号在其他设备兑换后，也需要更新 App 才能在旧设备查看这部分流水。积分摘要和既有流水数据可继续由服务端查询。

应用回退或暂停后保留兑换数据、幂等证据和积分流水；恢复后按原键查询回执。回退期间若旧服务不支持本接口，客户端保留尚未核实的原键。
