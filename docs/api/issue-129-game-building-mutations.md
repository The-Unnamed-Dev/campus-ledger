# #129 建筑合成与拆除

对应 [#129](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/129) 与 [Spec 10](../specs/spec_10_青禾校园契约.md) §5、§10、§12、§13。服务端实现见 [GameController](../../server/src/game/game.controller.ts) 和 [GameService](../../server/src/game/game.service.ts)。

## 接口

游戏默认开放（`GAME_ENABLED=false` 时关闭），按 [#127 校园读取与补建](issue-127-game-campus.md) 获取本人的建筑 id。两条接口均要求有效会话和 `Idempotency-Key`。键为 32～128 位 ASCII 字母、数字、连字符或下划线，一次操作及其重试使用原键。响应设置 `Cache-Control: no-store`。

| 路径 | 请求 | 成功响应 `data` |
| --- | --- | --- |
| `POST /game/merges` | `Content-Type: application/json`，`{"buildingIds":["00000000000000000000000000000001","00000000000000000000000000000002"]}` | `{ "building": …, "campus": … }` |
| `DELETE /game/buildings/00000000000000000000000000000001` | 无请求体 | `{ "refunded": 20, "campus": … }`（以拆除 Lv2 为例） |

两条路径均返回 HTTP 200。表中的省略号对应 [校园快照](issue-127-game-campus.md) 和快照中同结构的 `building` 对象。建筑 id 为 32 位小写十六进制字符串，`building.staff` 为员工 id 数组，`refunded` 是整枚青禾币数量。示例中若合成的是两栋 Lv1，成功返回的 `building.level` 为 2，`campus.coins` 由 200 变为 150。服务端按行优先选择保留的楼，与请求传入两个 id 的顺序无关。

成功后用响应里的完整 `campus` 更新地图和钱包。合成或拆除腾出空位后，客户端可重新调用补建。已建过楼的账目仍保留来源记录，今日尚未建且仍有次数的账目才可补建。同学到访、入住、产币和懒结算随 #131 交付。

## 失败与重试

| HTTP | 业务错误码 | 客户端处理 |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR`、`INVALID_IDEMPOTENCY_KEY` | 修正请求、参数或键格式。 |
| 409 | `GAME_MERGE_INVALID` | 所选建筑不存在、相同、归属不符或楼种、等级不匹配。刷新后重新选择。 |
| 409 | `GAME_BUILDING_INVALID` | 要拆的建筑不存在或归属不符。刷新快照。 |
| 409 | `GAME_COINS_INSUFFICIENT`、`GAME_MAX_LEVEL` | 提示余额不足或等级已满。 |
| 409 | `IDEMPOTENCY_CONFLICT` | 同一键已用于另一语义。 |
| 409 | `IDEMPOTENCY_RESULT_UNAVAILABLE` | 原操作已成功且回执过期。刷新校园核对。 |
| 503 | `GAME_UNAVAILABLE`、`SERVICE_UNAVAILABLE` | 游戏未开放，或数据库结果无法确认。对结果未知的操作，使用原键和原载荷重试。 |

提交后 24 小时内，同键同语义返回首次结果，包含原快照。回执过期后，数据库继续保留去重证据。客户端如已有更新的校园快照，应重新读取当前状态。

## 部署与联调

部署 [新增迁移](../../server/prisma/migrations/20261128120000_game_building_mutations/migration.sql) 后再启用新服务。迁移只创建新表，已有账号、账目、建筑与补建配额继续使用原结构。回退服务时保留新增表，恢复后仍可按原键确认已提交的操作。#130 可按上表接入地图交互，使用隔离 MySQL 验证扣币、拆除与同日再补建。赛季结算随 #135 交付。
