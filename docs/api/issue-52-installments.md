# #52 分期记账接口交接

关联 [#52](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/52) 与 Epic #7。契约及示例见 [Spec 03 §14](../specs/spec_03_记账模型与写入契约.md#14-分期记账)。部署与验证见[分期记账验证与恢复](../runbooks/分期记账验证与恢复.md)。

| 操作 | 接口 | 客户端接入 |
|---|---|---|
| 创建或确认同一分期 | `POST /ledger/installments` | Bearer 鉴权并传 `Idempotency-Key`。响应为 `201`，从 `data.entries` 展示期次、日期及金额 |
| 按月查询 | `GET /ledger/entries` | 沿用有界月份筛选和精确合计。普通账目的 `installment` 为空 |
| 逐期详情与维护 | `GET /ledger/entries/:id`、既有 PATCH 和 DELETE | 用详情的 `installment` 展示期次，编辑与删除沿用版本及幂等约定 |

App 在首次发起请求前将原键和原载荷写入设备安全存储。超时、网络失败、`404`、`500`、`503` 或处理中时，可重新打开分期界面确认原操作。`IDEMPOTENCY_RESULT_UNAVAILABLE` 表示原操作已提交，应到账单核对。错误状态和确认规则以 Spec 03 §14.9 为准。

首次创建按所选首期业务日入账，后续期从各自月份的 1 日入账。显示日期以确认响应为准。

App 分期入口采用构建期设置 `LEDGER_INSTALLMENTS=enabled`。启用顺序及服务端门禁见运行手册。
