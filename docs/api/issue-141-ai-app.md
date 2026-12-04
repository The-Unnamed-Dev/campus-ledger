# #141 小禾 Android 接入

范围见 [#141](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/141)，所属 [#97](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/97)，总体验收见 [#112](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/112)。

界面以文档仓 [`191294d` 的正式 PRD 与青禾记账 Demo](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/Campus-Ledger-Project-Doc/-/tree/191294d10393417f670df02ce90fd8bf362d75d2/prd) 为依据。App 共用首页明暗主题，问答为纯文字。授权名称和说明按 [Spec 11](../specs/spec_11_小禾消费问答契约.md)。

| 用户操作 | 现有接口与验收关注点 |
| --- | --- |
| 授权、撤回和账单范围 | [#158](issue-158-app-polish.md)。首次发送时同意账号级授权，设置中可撤回。前后台切换结束旧前台版本。 |
| 首问、同会话追问和恢复 | [#138](issue-138-ai-conversations.md)、[#140](issue-140-ai-settlement.md)。Android 依次呈现事件正文与确认终态。连接丢失时用原操作键查询。 |
| 核对账单依据 | [账单列表](issue-51-ledger-prd-fields.md)。以终态返回的账单范围打开同账号明细。未指定日期范围时按获授权的年份查看。 |
| 核对扣分、余额和任务 | [#140](issue-140-ai-settlement.md)、[#110](issue-110-engagement.md)。在回答底部展示已确认的 `points.charged`。回到首页后读取服务端积分摘要。 |
| 历史 | App 仅显示当前对话。历史及原操作查询接口继续保留，见 [#138](issue-138-ai-conversations.md) 和 [#158](issue-158-app-polish.md)。 |

提问和已有正文的回答可分别复制到 Android 系统剪贴板。复制内容取自该条消息，剪贴板预览按敏感内容处理。

模型输入的月支出合计仅从同一批获授权明细计算，使用整数分。所选范围覆盖整个当前月且已设置月预算时，附上按现有预算规则计算的余额。日期范围内的部分月只提供所选日期的支出合计。

本批沿用现有服务端 API、数据库、同济 AGI 和结算。向 Responses API 显式发送 `reasoning.effort=none`，让正文使用现有输出预算。流式响应超过字节上限时记录脱敏事件 `AI_MODEL_RESPONSE_LIMIT`，并保留原操作的结果未知语义。运行及验收步骤见[小禾 Android 联调与恢复](../runbooks/小禾Android联调与恢复.md)。
