# #68 个人商户别名接口交接

关联 [#68](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/68)，所属 EPIC-6 / #9。契约见 [Spec 05 §5.8、§6.6、§7](../specs/spec_05_微信账单导入与恢复契约.md)，实现见 [导入服务](../../server/src/imports/import-preview.service.ts)及[请求校验](../../server/src/imports/import-preview.controller.ts)。本说明对应本地候选实现；契约分支与功能实现须分别评审，尚未合入不能视为线上可用。

## 可用范围与前置

复用现有登录、微信 XLSX 上传和逐行审阅接口，不新增独立别名管理页面或接口。所有请求使用本人有效会话；生产使用 HTTPS，隔离本地联调可使用回环 HTTP。新模型迁移后须按[迁移手册](../runbooks/数据库迁移.md)为运行时账号授予新增业务表的 DML 权限，再启动候选服务；迁移工具不自动增加生产账号权限。

新批次的 `summary.stagingVersion` 为 `3`。候选服务兼容版本 `2` 的既有审阅批次；此类旧行没有别名原文摘要，仍能只改本次，保存别名须重新上传。版本 `1` 的批次仍不可审阅。

## 请求与返回

`PATCH /imports/:id/rows/:ordinal` 沿用 `Authorization: Bearer <token>`、`Content-Type: application/json`、`Idempotency-Key: <原操作键>`。`id` 是批次 ID，`ordinal` 是服务端返回的从零开始的行序号；`source` 必须原样使用该行返回的工作表和原始行号。

```json
{
  "version": 1,
  "source": { "sheet": "微信明细", "row": 2 },
  "corrections": { "merchant": "学校食堂" },
  "saveMerchantAlias": true
}
```

`version` 是本次操作预期的批次版本。`saveMerchantAlias` 是可选布尔值：省略或 `false` 表示只改本次；`true` 必须同时提交本次请求自己的非空合法 `corrections.merchant`，不能仅依赖此前存下的修正。商户文本沿用 Spec 03 的校验与 NFC 规范化规则；原文匹配规范化见 Spec 05，不用于改写用户选择的别名文本。

成功为 HTTP 200，示例：

```json
{
  "data": {
    "id": "0123456789abcdef0123456789abcdef",
    "ordinal": 0,
    "version": 2,
    "merchantAlias": { "outcome": "created", "version": 1 }
  }
}
```

外层 `version` 是新批次版本；`merchantAlias.version` 是别名版本，两者不同。`outcome` 为 `created`（首次保存）、`replaced`（覆盖不同内容）或 `unchanged`（同值保存，别名版本不变）。只改本次的响应保持原格式，不包含 `merchantAlias`。

后续上传仍用 `POST /imports`。本人同来源原文命中别名后，`GET /imports/:id?version=<审阅版本>` 的行响应新增：

```json
{
  "review": {
    "merchantAlias": { "merchant": "学校食堂", "version": 1 },
    "effective": { "merchant": "学校食堂" }
  }
}
```

此片段只展示新增相关字段，实际保留全部原有预览与审阅字段。未命中时 `review.merchantAlias` 为 `null`。`review.effective.merchant` 是供审阅的有效商户；用户修正（含显式清空）优先于快照。UI 可标注“已匹配个人别名”，并展示匹配版本；保存结果由 PATCH 响应核对。保存后当前行体现本次修正，当前批次其他相同原文行不会自动变化。

## 失败与安全重试

| HTTP / 机器码 | 处理 |
|---|---|
| 400 `INVALID_REQUEST` | 商户空值、超长、控制字符、缺少同请求修正或保存开关类型错误。修正输入后作为新操作提交 |
| 401 既有鉴权错误 | 恢复同一用户登录态后保留原操作键恢复，不换用户重放 |
| 404 `NOT_FOUND` | 批次或行不存在、或不属于当前用户；不区分他人资源 |
| 409 `MERCHANT_ALIAS_UNAVAILABLE` | 原商户不可作为匹配依据或旧行无原文摘要。可只改本次；如需保存，另行重新上传 |
| 409 `IMPORT_VERSION_CONFLICT` | 批次已更新、取消或到期，重新读取实际状态；重新审阅后再发新操作 |
| 409 `IMPORT_ROW_NOT_ELIGIBLE` / `IMPORT_REVIEW_UNAVAILABLE` | 沿用既有行资格、批次能力处理 |
| 409 `IDEMPOTENCY_CONFLICT` | 相同键对应不同载荷，先核对原操作；不可用换键掩盖未知结果 |
| 409 `REQUEST_IN_PROGRESS` | 原身份、原键、原载荷有界退避重试 |
| 503 / 网络中断 | 结果可能未知，保留原身份、原键、原版本和完整载荷重试；不能显示“保存成功”，也不能断言未保存 |

行修正、批次版本、别名和操作结果同事务保存。同键重试返回首次结果，后续覆盖不会改变首次保存回执。省略保存开关与显式 `false` 使用兼容旧请求的语义；同一键从只改本次改为保存会冲突。

## 联调状态

核对与回退步骤见[别名验证与恢复手册](../runbooks/个人商户别名验证与恢复.md)。本候选接入 #67 的 `POST /imports/:id/confirm`，确认时仅使用持久化的别名快照与本次修正，不查询最新映射；版本 2 的旧批次仍按原解析值或修正确认。快照商户与版本纳入确认的完整语义指纹，来源去重身份保持不变。

`confirmationAvailable` 沿用 #67 开关、批次状态和到期条件，不因保存别名而自动开启确认。确认请求只提交审阅版本，仍需对每行明确选择；客户端不能重新提交账目内容。候选包含真实确认后的商户/来源证据、原键重放、写账失败整体回滚及映射再次变化后的原快照恢复测试。执行结果以最终验收记录为准，不以预览或 mock 成功代替真实入账。
