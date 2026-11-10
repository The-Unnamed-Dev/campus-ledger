# #66 导入判重、逐行修正与入账决策接口交接

- issue：[#66](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/66)（EPIC-6 / #9，US-203）
- 契约：[Spec 05 §3.2、§5](../specs/spec_05_微信账单导入与恢复契约.md)，[Spec 03 §3.3](../specs/spec_03_记账模型与写入契约.md)
- 实现：`server/src/imports/import-review.ts`、`server/src/imports/import-preview.service.ts`、`server/src/imports/import-preview.controller.ts`

## 可用能力

| 场景 | 方法与路径 | 说明 |
|---|---|---|
| 上传账单（已有，#65） | `POST /imports` | 本次起新批次在上传事务内完成判重，响应 `duplicateDetection` 为 `complete` |
| 读取预览（已有，#65） | `GET /imports/:id?version=&offset=&limit=` | 本次起每行增加 `ordinal` 与 `review`，汇总增加 `duplicates` 与 `review` 计数 |
| 逐行修正与决策（新增） | `PATCH /imports/:id/rows/:ordinal` | 一次请求可同时提交修正、确认非重复和入账决策 |

- 鉴权：`Authorization: Bearer <token>`，所有操作只作用于本人批次。
- 前置条件：批次处于 `preview_ready` 且未到期（创建后 24 小时）。#65 时期上传的批次没有判重与审阅数据，`duplicateDetection` 为 `unavailable`，不能逐行操作，需重新上传。
- 判重与行操作**都不写账目**。确认入账由 #67 交付，批次的 `confirmationAvailable` 在此之前始终为 `false`。

## 预览中的审阅信息

`GET /imports/:id?version=3` 成功响应（节选一行；数据为虚构样例）：

```json
{
  "data": {
    "id": "5cb380de7007f0d1c16cda400a814e8e",
    "state": "preview_ready",
    "version": 3,
    "duplicateDetection": "complete",
    "confirmationAvailable": false,
    "summary": {
      "total": 7, "ready": 3, "needsConfirmation": 2, "invalid": 2,
      "sourceFormat": "wechat-detail-v1", "stagingVersion": 2,
      "duplicates": { "inFile": 1, "history": 1 },
      "review": { "include": 3, "skip": 0, "pendingInvalid": 1, "pendingConfirmation": 1, "pendingDuplicate": 2 }
    },
    "rows": [
      {
        "ordinal": 2,
        "kind": "needs_confirmation",
        "source": { "sheet": "微信明细", "row": 4 },
        "problems": [{ "code": "NEUTRAL_CONFIRMATION_REQUIRED" }],
        "normalized": { "transactionType": "零钱提现", "direction": null, "amountMinor": "1230", "occurredOn": "2026-01-02", "...": "..." },
        "sourceFields": null,
        "sourceTime": null,
        "review": {
          "defaultDecision": "skip",
          "decision": "include",
          "explicit": true,
          "duplicate": null,
          "duplicateOverride": false,
          "corrections": { "direction": "income" },
          "effective": { "amount": "12.30", "direction": "income", "occurredOn": "2026-01-02", "merchant": "示例商户", "note": "午餐", "categoryId": null },
          "eligible": true,
          "blockers": []
        }
      }
    ],
    "nextOffset": null
  }
}
```

字段说明：

- `ordinal`：行序号（从 0 开始），逐行操作的路径参数；与 `source`（工作表名、Excel 行号）一起定位一行。
- `review.defaultDecision`：服务端给的审阅初值。解析正常且非重复的行为 `include`，异常、中性交易、退款和重复行为 `skip`。默认值只用于展示，不授权入账。
- `review.decision`、`review.explicit`：当前生效的决策，以及它是否由用户显式设置。
- `review.duplicate`：`null`，或 `{ "reason": "in_file" | "history", "firstOrdinal": number | null }`。`in_file` 表示同一文件内重复，`firstOrdinal` 指向首次出现的行；`history` 表示本人以前导入过同一来源（含已删除的账目）。同一来源既有历史又在文件内重复时，文件内首行为 `history`，其后各行为 `in_file` 并指向该首行；每行只有一个原因，`summary.duplicates` 两项计数不重叠。交易单号无效（含单号单元格为公式或非法类型）的行不参与判重。
- `review.corrections`：用户已提交的修正。只包含提交过的字段，金额为两位小数的元字符串。
- `review.effective`：入账时将使用的值（修正优先，其次是解析值）。异常行未修正的字段为 `null`；退款行在用户选择前方向和金额为 `null`；中性交易在用户选择前方向为 `null`。
- `review.eligible`、`review.blockers`：能否入账，以及不能入账的原因：

| blocker | 含义 | 处理 |
|---|---|---|
| `SOURCE_ID_INVALID` | 交易单号无效，无法判重 | 只能不入账 |
| `UNCORRECTABLE_PROBLEM` | 问题出在交易单号、状态、公式或单元格类型，不可修正 | 只能不入账 |
| `CORRECTION_REQUIRED` | 异常行尚未提交全部五项修正 | 提交 `amount`、`direction`、`occurredOn`、`merchant`、`note`（后两项可为 `null`） |
| `DIRECTION_REQUIRED` | 中性交易或退款需要用户选择方向 | 修正 `direction` |
| `AMOUNT_REQUIRED` | 退款需要用户确认金额 | 修正 `amount` |
| `DUPLICATE_NOT_OVERRIDDEN` | 重复行未确认“非重复” | 提交 `duplicateOverride: true` |
| `CATEGORY_UNAVAILABLE` | 修正中选定的分类已被删除，或与生效方向不一致（读取时按当前分类判断） | 重新选择分类、清空分类，或改为不入账 |

- `summary.review`：`include`、`skip` 为生效决策计数，不含资格判断（已选入账的行若之后因分类被删除而不可入账，仍计入 `include`，以行的 `eligible` 为准）；`pending*` 为仍按默认值不入账、用户尚未处理的异常行、待确认行（中性、退款）和重复行。界面不得在存在待处理项时表述为“全部可入账”。

## 逐行修正与决策

```http
PATCH /imports/5cb380de7007f0d1c16cda400a814e8e/rows/2
Authorization: Bearer <token>
Idempotency-Key: <客户端生成的随机键>
Content-Type: application/json

{
  "version": 1,
  "source": { "sheet": "微信明细", "row": 4 },
  "corrections": { "direction": "income" },
  "decision": "include"
}
```

成功响应 `200`：

```json
{ "data": { "id": "5cb380de7007f0d1c16cda400a814e8e", "ordinal": 2, "version": 2 } }
```

- `version`（必填）：当前预览版本。每次成功的行操作都会使批次版本加 1，之后的读取和操作须使用新版本。
- `source`（必填）：该行预览中的 `source`，必须与 `ordinal` 对应的行一致。
- 以下三项至少提交一项：
  - `corrections`：对象或 `null`。对象只能包含 `amount`（元字符串，如 `"12.30"`，最多两位小数，范围 0.01～9999999999.99）、`direction`（`income`/`expense`）、`occurredOn`（`YYYY-MM-DD`，1000-01-01～9999-12-31）、`merchant`（≤100 码点，可为 `null`）、`note`（≤500 码点，可为 `null`）、`categoryId`（本人且方向与生效方向一致的分类，可为 `null`），按字段合并到已有修正；`null` 清空全部修正，恢复解析值。
  - `duplicateOverride`：布尔值，仅重复行可设为 `true`。
  - `decision`：`include` 或 `skip`。
- 响应只返回新版本，不返回行内容；需要最新状态时用 `GET /imports/:id?version=<新版本>&offset=<ordinal>&limit=1` 读取该行。
- 请求体不接受未声明字段，任何层级的重复字段都会被拒绝；路径不接受查询参数。

## 失败与重试

| HTTP | 错误码 | 场景 | 客户端处理 |
|---|---|---|---|
| 400 | `INVALID_REQUEST` | 请求体结构、未声明或重复字段、行定位与预览不一致、商户或备注不合法、批次或行号格式错误、缺少或重复 `Idempotency-Key`/`Content-Type` 头 | 修正请求后使用新键 |
| 400 | `INVALID_IDEMPOTENCY_KEY` | 幂等键格式不符（32～128 位 `A-Za-z0-9_-`） | 生成合规的新键 |
| 400 | `INVALID_AMOUNT` / `INVALID_BUSINESS_DATE` / `INVALID_DIRECTION` | 修正值不合法；`details[].field` 指出字段 | 提示用户修改后使用新键 |
| 400 | `CATEGORY_UNAVAILABLE` | 分类不属于本人，或与生效方向不一致 | 重新选择分类或方向 |
| 401 | `AUTHENTICATION_FAILED` | 会话无效或已撤销 | 重新登录为同一用户后重试 |
| 404 | `NOT_FOUND` | 批次不存在、属于他人，或行号超出范围 | 回到批次列表 |
| 409 | `IMPORT_VERSION_CONFLICT` | 版本已变更，或批次已取消、到期（含请求处理中跨过到期时间） | 重新读取预览，用新版本重新操作 |
| 409 | `IMPORT_ROW_NOT_ELIGIBLE` | 入账条件不满足（`details.blockers` 列出原因），或对非重复行确认非重复 | 按 blockers 补齐后再提交 |
| 409 | `IMPORT_REVIEW_UNAVAILABLE` | #65 时期上传的批次不支持审阅 | 重新上传 |
| 409 | `IDEMPOTENCY_CONFLICT` | 同一幂等键用于不同载荷 | 新操作使用新键 |
| 409 | `REQUEST_IN_PROGRESS` | 同一幂等键的并发请求正在提交 | 稍后用原键原载荷重试 |
| 503 | `SERVICE_UNAVAILABLE` | 数据库故障等，提交结果未知 | 用原键原载荷重试，不要换键 |

- 幂等：同一用户的同一幂等键加相同载荷，重放首次结果（相同的 `version`），不会再次递增版本。
- 同一版本上的并发修改只有一个成功，其余返回 `409 IMPORT_VERSION_CONFLICT`。

## 联调状态

- 已交付：判重（文件内重复、本人历史重复）、默认决策、逐行修正、重复覆盖与入账决策。
- 未交付：确认入账（#67）。在此之前没有接口会写入账目或来源证据，历史重复只有在 #67 确认入账后才会出现。
- 本地验证见 [微信账单上传与预览验证](../runbooks/微信账单上传与预览验证.md)；本接口的行为验证位于 `server/test/migration/import-review.mjs`（真实 HTTP 与隔离 MySQL）。
