# #135 月度赛季结算与校史馆

依据 [Spec 10](../specs/spec_10_青禾校园契约.md) §8、§10 和 §12。

## 校园快照

`GET /game/campus`、`POST /game/builds/sync` 和其他校园写接口的快照新增 `seasonHistoryAvailable: true`。已有 `seasonScore` 继续表示本月楼的等级分之和。客户端看到能力标记后可以显示「校史馆」。

`settledSeason` 在本次完成有楼赛季的结算时返回记录，其余为 `null`。写接口重放仍返回原回执，客户端按赛季去重。结算响应丢失时，校史馆仍可查已提交记录。

## GET /game/seasons

仅限本人，无请求体，`Cache-Control: no-store`。每页最多 6 条，按赛季倒序。首页不传参数。下一页传 `?cursor=YYYY-MM`，查询早于该月份的记录。非法月份、重复参数和未知参数返回 400，未登录返回 401，校园停用返回 `503 GAME_UNAVAILABLE`。读取历史本身不触发结算。

```json
{
  "items": [{
    "season": "2026-12",
    "buildingCount": 1,
    "levelCounts": [0, 0, 0, 0, 1],
    "highestLevel": 5,
    "score": 50,
    "buildingCoins": 960,
    "vaultCoins": 18,
    "pointsReward": 10,
    "pointsPending": false,
    "budgetMet": true,
    "buildings": [{ "family": "canteen", "level": 5, "tile": { "x": 0, "y": 0 } }],
    "settledAt": "2026-12-31T16:01:00.000Z"
  }],
  "nextCursor": null
}
```

各级数量按 Lv1 到 Lv5 排列。建筑和金库发放的币数分别记入历史。月预算只比较当月实际支出，支出等于预算也达标，计划支出不计入。未设预算或超额时按原价折算。积分未就绪时 `pointsPending` 为 true，后续成功访问校园时可补发，每次最多补发一条。

## 上线与兼容

- 迁移仅新增赛季记录表，旧服务仍可读写已有校园表。更新服务先完成数据库迁移和运行账号表级授权，再接收校园流量。应避免在同一部署中长期混用启用结算的服务与旧服务。
- 以北京时间自然月为准。过渡期同一张地图可能已有多个月份的楼，按创建时间保留本月楼和岗位，仅给最近一个有楼的旧月生成记录，移除其余旧楼并解除旧岗位。既有已入库余额全额转出可领取的整币，旧服务未保存分月余额，无法追拆已入库产量。新一季从本月边界或更新的既有产量进度继续计算。
- `GET /engagement/points/entries` 使用 `X-Points-Entry-Reasons: campus_season` 可读取赛季奖励流水。旧客户端会拒绝未知的流水原因，缺少该标记的请求省略赛季条目，积分余额仍包含赛季奖励。
- 发生事务错误时，校园返回 503 可重试，已有账目和导入不受影响。已经成功结算的记录、积分和钱包保留，回退二进制不会逆转已结算的赛季。需要暂停后续结算时可关闭校园开关。
