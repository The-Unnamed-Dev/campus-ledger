# #131 同学与青禾币接口

规则见 [Spec 10 §6–7](../specs/spec_10_青禾校园契约.md)。以下接口使用 `Authorization: Bearer <token>` 和 `Idempotency-Key`，返回全局 `{ data }` 或 `{ error }` 包装，响应带 `Cache-Control: no-store`。

| 方法与路径 | 请求 | 成功 `data` |
| --- | --- | --- |
| `POST /game/citizens/{id}/residence` | 无请求体 | `{ citizen, campus }` |
| `PUT /game/citizens/{id}/job` | JSON `{ "buildingId": "<id>" }`，或 `{ "buildingId": null }` 离岗 | `{ citizen, campus }` |
| `POST /game/collect` | 无请求体 | `{ collected, campus }` |

`campus` 与 `GET /game/campus` 的 `data` 同形。`GET /game/campus` 与 `POST /game/builds/sync` 首次到达北京时间新业务日时生成访客。当天重复操作保留已有访客，已入住的同学一直保留。新邀请只接受当天到访的访客。已成功的邀请在回执的 24 小时有效期内可以用原键和同一访客 ID 重试，包括跨北京时间午夜，返回首次提交的响应。回执到期后仍保留幂等键的去重证据。

`campus.citizens` 包含居民与当天访客。每条档案包含 `id`、`templateKey`、`name`、`personality`、`abilities`、`favoriteFamily`、`lines`、`status`、`buildingId`、`matchScore`、`mood`。`abilities` 的五项键为 `cooking`（厨艺）、`knowledge`（学识）、`sports`（运动）、`social`（社交）、`handiwork`（动手），分值为 1～5。`status` 为 `visitor` 或 `resident`。已派工者的 `matchScore` 是当前楼的主能力分值，`mood` 为 `happy`（4～5）、`neutral`（3）或 `unhappy`（1～2）。未派工时 `buildingId`、`matchScore` 和 `mood` 为 `null`。

`campus.streakDays` 读取连续记账天数。`campus.weather` 为 `sunny`、`cloudy`、`overcast` 或 `rainy`。`campus.buildings[].staff` 是按派工时间排序的同学 ID 列表，`hourlyRate` 是当前楼栋每小时产量，以币为单位，可带小数。空楼参见 [#155 接口交接](issue-155-game-empty-building-production.md)。`campus.vault.amount` 和 `collected` 以整币表示。金库无可领取整币时，领取成功并返回 `0`。

| HTTP | 错误码 | 客户端处理 |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR`、`INVALID_IDEMPOTENCY_KEY` | 修正请求参数或幂等键 |
| 401 | `AUTHENTICATION_FAILED` | 重新登录 |
| 409 | `GAME_CITIZEN_INVALID` | 刷新校园，确认访客当天到访或居民已入住 |
| 409 | `GAME_BUILDING_INVALID`、`GAME_JOB_FULL` | 刷新建筑岗位，再选择建筑 |
| 409 | `IDEMPOTENCY_CONFLICT` | 原键对应其他操作，新的操作使用新键 |
| 409 | `IDEMPOTENCY_RESULT_UNAVAILABLE` | 刷新校园确认原操作结果 |
| 503 | `GAME_UNAVAILABLE`、`SERVICE_UNAVAILABLE` | 保留现有界面状态，结果未知时用原键重试 |

结算在校园事务内完成。换岗、离岗、合成、拆楼在修改员工或楼等级前结算已有产量；新岗位与楼等级从修改时开始生效。天气使用本次操作在加锁前读取的当月实际支出和预算快照，作为结算时段的近似。该实现供 #132 接入同学界面、#133 读取天气及 #135 接续赛季结算。部署及回退见[青禾校园发布与回退](../runbooks/青禾校园发布与回退.md)。
