# #69 导入预览筛选与分页

- 所属工作项 [#69](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/69)。鉴权、版本与行字段沿用 [#66 接口说明](issue-66-import-review.md) 和 [Spec 05](../specs/spec_05_微信账单导入与恢复契约.md)。
- 实现位于 `server/src/imports/import-preview.controller.ts` 与 `server/src/imports/import-preview.service.ts`。适用于开发或测试环境中本人尚未过期的上传批次。

```http
GET /imports/<批次ID>?version=1&page=1&limit=20&filter=review
Authorization: Bearer <会话令牌>
```

`page` 从 1 开始，`limit` 支持 1～100，App 每页 20 行。`filter` 省略时为 `all`。`review` 返回整个批次中解析无效、待确认或疑似重复的记录，按原始行序号排列，重叠记录只计一次。页码模式使用 `page`，原偏移模式继续使用 `offset` 并保持原响应。

预览就绪时，页码模式在现有响应中新增 `pagination`。下例返回待核对筛选的第一页，`rows` 展示字段结构的节选。

```json
{
  "data": {
    "state": "preview_ready",
    "version": 1,
    "pagination": { "page": 1, "limit": 20, "totalRows": 1, "reviewRows": 1 },
    "rows": [{ "ordinal": 150, "kind": "needs_confirmation" }],
    "nextOffset": null
  }
}
```

`totalRows` 是当前筛选结果的总行数，`reviewRows` 是整批待核对总行数。无结果时返回第一页和空数组。请求页码超出实际页数时返回最后一页。取消或过期返回批次终态及空行。

未知筛选值、非法页码及同时指定 `page`、`offset` 返回 400。读取超时可重试相同页码和筛选条件。使用脱敏 XLSX 联调，核对首 20 行之后的待核对记录能通过筛选直接显示。

#70 为本人尚可预览的批次补充了版本冲突信息。预览读取返回 `409 IMPORT_VERSION_CONFLICT` 时，`error.details.currentVersion` 提供当前版本。客户端可用该版本重新读取并让用户再次核对。旧服务返回 409 时可能没有该字段，此时提示重新上传。批次不存在或属于其他用户时仍返回 404。

可审阅批次的预览返回 `selection`，含整个批次中用户已明确选择入账的行数 `count`，以及按元返回的两位小数字符串 `income` 和 `expense`。筛选与分页不改变统计范围。确认时仍复核分类和行资格。
