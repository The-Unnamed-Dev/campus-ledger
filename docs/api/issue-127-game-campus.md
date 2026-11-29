# #127 青禾校园：存档与记账建造

- issue：[#127](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/127)（[EPIC-17] #125）
- 契约：[Spec 10 青禾校园契约](../specs/spec_10_青禾校园契约.md) §3、§4、§11～§13
- 实现：`server/src/game/`

## 可用能力

| 场景 | 方法与路径 | 说明 |
|---|---|---|
| 读取校园 | `GET /game/campus` | 首次读取自动建档（初始 200 青禾币）；返回快照 |
| 记账后补建 | `POST /game/builds/sync` | 把“今天创建、尚未建楼”的账目补建成 Lv1 楼，返回本次新建的楼 |

- 鉴权：`Authorization: Bearer <token>`，归属只取自会话。
- 两个接口都不接受查询参数；`sync` 无请求体，只额外容忍 `Content-Type: application/json` 的 `{}`；其他类型的请求体（如 `text/plain`、表单）、非空 JSON、畸形 JSON 一律 400 `VALIDATION_ERROR`。
- 所有 `/game` 响应（含请求体解析失败的 400）都带 `Cache-Control: no-store`。
- 前置条件：游戏默认开放（`GAME_ENABLED=false` 时关闭，见 Spec 10 §13.2）。开放后的第一次访问写入启用时刻，早于该时刻创建的账目不会补建。
- 建议调用时机：首页获得焦点时先 `sync` 再渲染（`sync` 已带回完整快照，无需再 `GET`）；记一笔成功、导入确认成功后再调一次 `sync`。重复、并发调用安全。

## 请求与响应示例

```http
POST /game/builds/sync
Authorization: Bearer <token>
```

```json
{
  "data": {
    "built": [
      {
        "building": { "id": "a1b2…", "family": "canteen", "level": 1, "tile": { "x": 0, "y": 0 }, "staff": [], "hourlyRate": 0 },
        "entry": { "id": "e9f8…", "direction": "expense", "amount": "12.50", "categoryName": "餐饮", "occurredOn": "2026-11-25" }
      }
    ],
    "landFull": false,
    "campus": { "…": "同 GET /game/campus 的快照" }
  }
}
```

`GET /game/campus` 快照：

```json
{
  "data": {
    "rulesVersion": "campus-v1",
    "businessDay": "2026-11-25",
    "serverNow": "2026-11-25T04:00:00.000Z",
    "season": "2026-11",
    "seasonScore": 5,
    "coins": 200,
    "vault": { "amount": 0, "cap": 1000 },
    "land": { "columns": 5, "rows": 6 },
    "buildings": [ { "id": "…", "family": "canteen", "level": 1, "tile": { "x": 0, "y": 0 }, "staff": [], "hourlyRate": 0 } ],
    "citizens": [],
    "quota": { "used": 5, "limit": 5 },
    "weather": null,
    "streakDays": 0,
    "exchange": { "available": false, "weekRemaining": 0 },
    "settledSeason": null
  }
}
```

字段说明：

- `family`：楼种，按账目分类图标映射（Spec 10 §4.2），11 种：`canteen`、`bike_shed`、`store`、`library`、`court`、`dorm`、`clinic`、`bank`、`work_center`、`post`、`club`。未分类账目为 `club`。
- `tile`：坐标从 0 开始，`x` 为列（0～4）、`y` 为行（0～5）；新楼按行优先、从左到右放入第一个空格。
- `entry.amount`：两位小数字符串（元）；`entry.categoryName` 未分类时为 `null`；`entry.occurredOn` 为账目业务日期。
- `landFull`：本次因地块已满还有账目没建；腾出空格后当天再调 `sync` 仍可补建。
- `businessDay`、`season` 按北京时间；`serverNow` 为 UTC。
- 数值为整数（青禾币、次数、等级）。

**本批占位字段**（快照结构已定，值由后续 issue 填充，前端可先按空值渲染）：`staff`/`hourlyRate`/`citizens`/`vault` 产币与天气 `weather`（#131）、`streakDays`（Spec 09 连续记账，!97 合入后）、`exchange`（#136）、`settledSeason`（#135）。

## 失败与重试

| HTTP | 错误码 | 处理 |
|---|---|---|
| 401 | `AUTHENTICATION_FAILED` | 重新登录 |
| 400 | `VALIDATION_ERROR` | 去掉查询参数或请求体 |
| 503 | `GAME_UNAVAILABLE` | 游戏已应急关闭，前端在校园位置提示“青禾校园暂未开放”，不影响记账 |
| 503 | `SERVICE_UNAVAILABLE` | 数据库不可用或结果未知；稍后重试 `sync`（天然幂等，不会重复建楼） |

## 联调状态

- 本批只交付存档与建造；合成、拆除、同学、产币、赛季、兑换接口分别由 #129、#131、#135、#136 交付。
- **跨月（#135 交付前）**：本批没有赛季结算。北京时间进入新月后，快照的 `season` 显示新月份，但存档仍记旧月份，楼不清空，`seasonScore` 计入地图上全部楼（含上月建的）。结算、清图和跨月存量由 #135 负责。
- 迁移：`20261125120000_game_campus`（5 张校园表）与 `20261125140000_ledger_entries_created_at_idx`（`ledger_entries (user_id, created_at, id)` 索引，补建只按当天创建时间范围扫描，历史账量增长不影响）。均为增量，旧版服务可继续读写账目。
- 本地联调：游戏默认开放，无需额外设置（要验证关闭状态时设 `GAME_ENABLED=false`）；迁移按[数据库迁移](../runbooks/数据库迁移.md)执行。
