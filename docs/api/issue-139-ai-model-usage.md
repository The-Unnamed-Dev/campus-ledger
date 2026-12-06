# #139 小禾模型用量和费用门禁

交付范围见 [#139](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/139)。业务规则见 [Spec 11 §7](../specs/spec_11_小禾消费问答契约.md#7-用量预算与动态报价)。问答路径和身份规则见 [#138](issue-138-ai-conversations.md)。实现见[用量记录和费用门禁](../../server/src/ai/ai-model-usage.store.ts)与[价表](../../server/src/ai/ai-token-pricing.ts)。

## App 问答状态

沿用原问答操作响应。新操作发回 `status: "failed"` 时有两种新增原因，之后的同键查询和重放也返回同一状态。

| `reason` | 建议提示 |
| --- | --- |
| `budget_limit` | 小禾今日服务额度已用完，请稍后再试。 |
| `capacity_limit` | 小禾正在忙，请稍后再试。 |

预算配置不可用时返回既有的 `unavailable`。客户端在重试前仍应核对原操作。模型用量、项目成本和报价供服务端核算。

## 服务端查询与定价

- `AiModelUsageStore.summarize` 以环境和左闭右开的时间区间查询，可筛选模型及授权类型。授权类型区分仅当前年和携带额外年份。完整授权年份可通过原问答记录核对。分组包含已确认发送或可能发送、用量状态、调用数、有效计数和可得 token 之和。金额以整数纳元返回，`estimatedCost` 是可得估价，`budgetCharge` 是门禁占用。没有观测结果的发送资格保留其可能发送和预算占用状态。
- `AiModelUsageStore.forOperation` 接受服务端内部问答 ID。需要先按原会话及操作键找到该 ID。统计查询是服务端内部调用。#139 的汇总从本版部署后的发送资格开始，早期 #138 的报告值仍在原操作上。
- `AiModelUsageStore.quote` 接受结果事务和服务端内部问答 ID，返回积分报价、价格版本和用量状态，供 #140 成功结算时使用。
- 管理端可提供 `AiTokenPricing.resolve(model, at)`，返回生效版本与三种纳元／token 单价。返回空值时使用本地默认价，配置错误时停止新发。默认价表的时段包含 [2026 年国家放假安排](https://www.beijing.gov.cn/cs/gncs/zcwj/202603/t20260327_4568275.html) 与 [2027 年国家放假安排](https://chinajob.mohrss.gov.cn/h5/c/2026-11-09/635850.shtml)。

## 配置、验证和恢复

1. 暂停所有实例的新发送，先部署迁移。逐表授权给用量和预算表增加 `SELECT`、`INSERT`、`UPDATE`。更新所有处理小禾的实例后再在隔离环境启用。
2. 设置 `AI_MODEL_DAILY_BUDGET_YUAN`，例如隔离验证使用 `20`。项目估价可用 `AI_MODEL_PROJECT_COST_NANOS` 指定三个整数，依次为命中输入、未命中输入和输出，单位纳元／token。默认 `40,2000,8000` 是运营估算参考值。用 `AI_MODEL_OFF_PEAK_DATES` 追加逗号分隔的北京时间日期。
3. 凭据现由 [#108 托管池](issue-108-ai-credentials.md) 提供，旧默认槽位设置不再生效。切换及配置恢复遵循 [托管密钥手册](../runbooks/小禾托管密钥.md)，生产启用继续按 Spec 11 的前置条件执行。
4. 通过 `npm run preflight:db:groups -- migration ai` 验证带数据升级、恢复、跨实例并发和费用门禁。托管池的真实华为云 MaaS 验证接受受保护的 `CAMPUS_LEDGER_AI_LIVE_KEYS_FILE`（JSON 对象含 `keys` 数组），只在隔离环境执行合成输入。日志中的预算阈值、预算拒绝、并发拒绝和异常用量事件可作为运营告警输入。
5. 回退前暂停所有实例外发并核对在途请求，保留历史、用量和未知成本。恢复仍使用原操作查询。退回 #138 时维持外发关闭，直到所有处理新问答的实例恢复本版门禁。
