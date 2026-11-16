# #67 确认微信账单导入

所属 EPIC-6 / US-203。审阅接口见 [#66 接口说明](issue-66-import-review.md)，权威语义见 [Spec 05](../specs/spec_05_微信账单导入与恢复契约.md)。首次启用与回退见[导入确认运行手册](../runbooks/微信导入确认与恢复.md)。

## 交付能力

`GET /imports/confirmed-count` 使用本人有效会话，返回 `data.count`。它统计成功确认的批次，重复请求确认回执或后续删除账目均不改变已确认批次的计数。

`POST /imports/{batchId}/confirm` 使用有效 Bearer 会话，批次必须属于该用户。服务端开关 `IMPORT_CONFIRM_ENABLED=true` 才受理首次确认；缺省关闭。关闭期间同用户、同键、同载荷的已成功确认仍可查询原回执。预览的 `confirmationAvailable` 表示开关和批次阶段可用，**不表示所有行已经审阅**。

请求头：`Content-Type: application/json`、`Idempotency-Key: <32～128 位字母数字下划线或连字符>`。JSON 仅允许 `version`，它必须是用户实际审阅的当前预览版本。每行都须先通过 #66 接口明确保存 `include` 或 `skip`；客户端不能传入账单、用户 ID、覆盖结果或来源证据。

```http
POST /imports/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/confirm
Authorization: Bearer <token>
Idempotency-Key: example_confirmation_key_0000000001
Content-Type: application/json

{"version":3}
```

成功返回 201，`data` 示例（标识仅示意）：

```json
{"data":{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","version":4,"entries":[{"ordinal":0,"entryId":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","evidenceId":"cccccccccccccccccccccccccccccccc","override":false}]}}
```

`ordinal` 为预览行号索引；`entryId` 用于既有账目详情、筛选、编辑及删除；`evidenceId` 标识对应来源证据，`override` 表明用户显式覆盖重复提示。金额等账目详情通过既有账目接口读取。响应禁止缓存。

## 错误与恢复

| HTTP / 代码 | 客户端处理 |
|---|---|
| 400 `INVALID_REQUEST` / `INVALID_IDEMPOTENCY_KEY` | 修正格式或键后再提交；重复 JSON 字段和未声明字段均拒绝 |
| 401 `AUTHENTICATION_FAILED` | 恢复同一用户身份，再使用原键和原请求核对 |
| 404 `NOT_FOUND` | 批次不存在或不属于当前用户；旧服务 404 不证明原确认失败 |
| 409 `IMPORT_VERSION_CONFLICT` / `IMPORT_REVIEW_UNAVAILABLE` | 重新读取批次并审阅；旧阶段批次需重新上传 |
| 409 `IMPORT_DECISION_REQUIRED` / `IMPORT_ROW_NOT_ELIGIBLE` / `CATEGORY_UNAVAILABLE` | 明确处理每行，修正不可入账项或重新选择分类 |
| 409 `IMPORT_NOTHING_SELECTED` | 全部跳过，未生成账目；重新审阅并选择后再提交 |
| 409 `IMPORT_SOURCE_CONFLICT` | 来源在审阅后已有证据；重新上传/审阅后由用户决定是否覆盖 |
| 409 `IDEMPOTENCY_CONFLICT` | 原键绑定不同批次或版本；新操作使用新键 |
| 409 `REQUEST_IN_PROGRESS`、500、503、超时或断线 | 不推断失败；保留原用户、批次、版本和键，有界退避重试 |
| 409 `IDEMPOTENCY_RESULT_UNAVAILABLE` | 首次结果不可无损恢复；不得换键自动重做，查看现有账目并人工核对 |

成功回执自提交后至少保留 24 小时；正常清理后只保留幂等和来源证据。删除任一导入账目会在删除交易中清除整批回执及异常残留暂存，原键不会重新入账。成功的原上传键仍返回当前终态，不恢复已清除的行。
