# #51 账单 PRD 展示字段与预置分类接口交接

关联 [#51](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/51)，EPIC-3 / #7。契约见 [Spec 03 §15](../specs/spec_03_记账模型与写入契约.md)，实现位置：`server/src/ledger/`、`server/src/categories/preset-categories.ts`、`server/src/auth/registration.service.ts`、`server/src/imports/import-confirm.service.ts`，迁移 `server/prisma/migrations/20261113120000_issue51_prd_fields/migration.sql`。验证步骤见[运行手册](../runbooks/账单PRD字段与预置分类验证.md)。

本 MR 由纯前端扩展为跨端交付：新增后端能力随同一 MR 交付，前端不再把这些字段作为占位缺口。

## 可用能力

| 场景 | 方法与路径 | 鉴权 | 变化 |
|---|---|---|---|
| 账单分页列表 | `GET /ledger/entries` | `Authorization: Bearer <token>` | 响应新增 `totalCount`，`items` 新增 `scene`、`source` |
| 账单详情 | `GET /ledger/entries/:id` | 同上 | 响应新增 `scene`、`source` |
| 快速/手工记账 | `POST /ledger/entries` | 同上 + `Idempotency-Key` | 可选 `scene`；拒绝客户端提交 `source` |
| 编辑账目 | `PATCH /ledger/entries/:id` | 同上 + `Idempotency-Key` | 可写/清空 `scene`；`source` 不可改 |
| 删除账目 | `DELETE /ledger/entries/:id` | 同上 + `Idempotency-Key` + `X-Ledger-Version` | 无变化 |
| 分类列表 | `GET /categories` | 同上 | 每项新增 `isPreset` |
| 分类删除/编辑 | `DELETE`、`PATCH /categories/:id` | 同上 + `Idempotency-Key` | 预置分类返回 `409 / CATEGORY_PRESET` |
| 注册 | `POST /auth/register`、`POST /auth/dev-registration` | 见各自契约 | 新账号在注册事务内生成 10 个预置分类 |

无新增端点、无新增操作域。旧客户端忽略新增响应字段即可继续工作。

错误码兼容：收入账目提交非空场景及修改或删除预置分类时，旧实现可能错误返回 `HTTP_ERROR`。修复后分别返回下文约定的 `INVALID_SCENE` 和 `CATEGORY_PRESET`；HTTP 状态、拒绝写入和幂等行为不变。前端联调时可在混合版本期间兼容旧版 `HTTP_ERROR`，并在升级后按具体错误码提示。

## 请求与响应

`GET /ledger/entries?from=2026-11-01&to=2026-12-01&direction=expense&limit=2` 成功响应（`data` 包装、`Cache-Control: no-store`）：

```json
{
  "data": {
    "items": [
      {
        "id": "0123456789abcdef0123456789abcdef",
        "amount": "18.00",
        "direction": "expense",
        "categoryId": "1123456789abcdef0123456789abcdef",
        "scene": "takeout",
        "source": "manual",
        "occurredOn": "2026-11-03",
        "merchant": "三食堂",
        "note": "午餐",
        "version": 1,
        "createdAt": "2026-11-03T12:00:00.000Z",
        "updatedAt": "2026-11-03T12:00:00.000Z"
      }
    ],
    "nextCursor": null,
    "totalCount": 3,
    "totals": { "income": "0.00", "expense": "18.00", "balance": "-18.00" }
  }
}
```

- `totalCount` 是**筛选后全部账目**的精确笔数，与 `totals` 同一事务同一快照，不受 `limit`、`cursor` 影响；翻页时不变。金额单位为元、两位小数十进制字符串，不得转浮点再计算。
- `scene`：`dine_in` / `takeout` / `other` 或 `null`；中文「堂食/外卖/其他」为界面映射。按**提交后的最终方向**判定：最终为支出才可为非空；把支出改成收入时服务端自动清空已有场景；最终方向为收入时提交非空场景返回 `INVALID_SCENE`。若该账目仍带支出分类，改方向会先由复合外键返回 `400 / CATEGORY_UNAVAILABLE`（既有约束），需先改分类或清空。
- 列表的三条 SQL 各带 `MAX_EXECUTION_TIME(1500)`（合计上限 4500ms，低于事务 `timeout: 5000`）；详情、统计、月历等既有只读接口仍为 4000ms。列表在超限时整体 503，客户端按只读失败重试即可，不要显示成零账单。
- `source`：`manual`（手工记账）或 `wechat`（微信账单导入确认），由服务端写入；编辑与删除不改写。
- `to` 是**不包含**的上界：查 11 月 3 日当天用 `from=2026-11-03&to=2026-11-04`。
- `GET /categories` 单项示例：`{ "id": "...", "name": "餐饮", "icon": "food", "direction": "expense", "isPreset": true, "createdAt": "...", "updatedAt": "..." }`。预置分类为支出 6 类（餐饮/生活/出行/学习/娱乐/其他）、收入 4 类（生活费/兼职/退款/其他）；**已有账号不回填**。

创建带场景的账目：

```text
POST /ledger/entries
Authorization: Bearer <token>
Idempotency-Key: <32~128 位 [A-Za-z0-9_-]>

{ "amount": "18.00", "direction": "expense", "occurredOn": "2026-11-03", "merchant": "三食堂", "scene": "takeout" }
```

编辑场景（省略表示不改、`null` 表示清空），`version` 必填：

```text
PATCH /ledger/entries/0123456789abcdef0123456789abcdef
Authorization: Bearer <token>
Idempotency-Key: <同一逻辑操作复用同一键>

{ "version": 1, "scene": "dine_in" }
```

## 失败与重试

| HTTP / 错误码 | 情况 | 客户端处理 |
|---|---|---|
| 400 `INVALID_REQUEST` | 未声明字段（含任何 `source`）、重复/空参数、非法场景值 | 修正输入；不占用幂等键 |
| 400 `INVALID_SCENE` | 收入账目提交非空场景，或显式 `direction=income` 同时带场景 | 清除场景或改为支出；不写入 |
| 400 `INVALID_AMOUNT` / `INVALID_BUSINESS_DATE` | 沿用 Spec 03 原有语义 | 修正输入 |
| 409 `LEDGER_VERSION_CONFLICT` | 版本并发 | 重新读取详情后再编辑 |
| 409 `CATEGORY_PRESET` | 删除/改名/改图标预置分类 | 提示预置分类不可修改；该失败不写幂等回执 |
| 409 `CATEGORY_NAME_CONFLICT` | 与同方向已有分类（含预置）重名 | 换名称 |
| 409 `IDEMPOTENCY_CONFLICT` / `REQUEST_IN_PROGRESS` | 同键异载荷、原操作在途 | 用原键原载荷重试，不换键 |
| 409 `IDEMPOTENCY_RESULT_UNAVAILABLE` | 账目列值损坏（历史回执/人工修数写入非法场景或来源），或原操作结果已无法安全恢复 | 停止自动重试，人工核对账目；不得视为未提交 |
| 503 `SERVICE_UNAVAILABLE` / `LEDGER_TEMPORARILY_UNAVAILABLE` | 数据库不可用或能力门禁关闭 | 查询失败不得显示为零账单；写入按结果未知处理，原键原载荷确认 |
| 401 `AUTHENTICATION_FAILED` | 会话失效 | 重新登录 |

写入幂等与结果未知恢复沿用 Spec 03 §7、§8；查询为只读重查，无幂等键，失败可重试。`scene` 已纳入创建/编辑指纹，同键不同场景返回 `IDEMPOTENCY_CONFLICT`；无场景的历史回执仍可重放。

## 联调状态

- 已交付：精确 `totalCount`、场景读写与校验、来源写入与展示、预置分类生成与保护、导入确认为 `wechat`、迁移与带数据升级验证。
- 未交付（不属本 issue）：自定义分类新建/长按删除前端入口、预算设置弹层、小禾/AI/积分/签到、报表导出。前端界面先按 PRD 保留占位，不模拟成功。
- 前端需注意：新账号才有预置分类；不要用当前页笔数或金额冒充总笔数/总额；收入方向不显示场景；导入账目编辑后仍显示「导入」。
