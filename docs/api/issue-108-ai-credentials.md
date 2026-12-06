# #108 小禾托管密钥管理接口

所属 Epic #13。工程边界见 [Spec 11 §6.2、§6.7、§7](../specs/spec_11_小禾消费问答契约.md)，分类共享接口边界见 [Spec 14 §8](../specs/spec_14_AI账单自动分类契约.md)。本交付覆盖隔离环境的管理端和模型轮换；生产启用按独立发布验收执行。

## 管理端接口

均要求 Bearer 登录态和当前管理员角色；普通账号返回 403 / `ADMIN_REQUIRED`，无效登录态返回 401。成功统一 `{ "data": ... }`，`Cache-Control: no-store`。除审计分页外不接受查询参数，请求体严格拒绝未知字段。响应中不含明文、密文、指纹和上游原文。

| 方法及路径 | 行为 |
| --- | --- |
| `GET /admin/ai-credentials` | 当前环境、固定模型、池 `revision`、`paused`、`enabledCount` 和 `items`。每项返回 `slot`、`enabled`、`version`、`verifiedAt`。未在华为云 MaaS 验证过的旧槽位额外返回 `requiresReplacement: true` 和 `enabled: false`，并从启用数排除。 |
| `POST /admin/ai-credentials/operations` | 带 `Idempotency-Key`，提交验证或配置修改。 |
| `GET /admin/ai-credentials/operations/{key}` | 查询本管理员原操作；不存在为 `data: null`，不触发验证或修改。 |
| `GET /admin/ai-credentials/audit?before={cursor}` | 每页最多 50 条，`items` 和 `nextBefore`；省略游标取最新。 |

操作键为 22–128 位 URL 安全字符。载荷 `revision` 是所见池版本，其他字段如下：

| `action` | 字段 | 结果 |
| --- | --- | --- |
| `verify` | `revision, key` | 只验证候选，成功为 `verified`，不改变池。 |
| `add` | `revision, key` | 验证后添加并启用。 |
| `replace` | `revision, slot, key` | 验证后替换并启用该槽位。失败保留原配置。 |
| `disable` | `revision, slot` | 立即退出新分配；原在途不换钥、不重发。 |
| `enable` | `revision, slot` | 重新验证已属于当前上游的密钥后启用。旧槽位返回 `credential_provider_changed`，通过 `replace` 提交新的华为云 MaaS 密钥。 |

`key` 只能通过 HTTPS 请求体输入，16–256 位字母、数字、下划线或连字符。不得放进地址、日志、静态配置或构建变量。

操作回执与审计项包含 `operationKey, actorId, action, slot, state, reason, revision, createdAt, finishedAt`。状态为 `validating`、`verified`、`applied`、`rejected` 或 `unknown`。查询过期且未确认的验证显示 `unknown / outcome_unknown`，不自动再次调用模型。明确失败原因包括 `credentials_rejected`、`provider_limit`、`invalid_answer`、`duplicate_credential`、`slot_not_found`、`pool_full`、`capacity_limit`、`budget_limit`、`unavailable`。不使用上游原文生成提示。

配置版本冲突返回 409 / `IDEMPOTENCY_CONFLICT`，安全回执在 `error.details`；同键异载荷也返回 409。网络、429 或 5xx 不能判定失败：保留原键和载荷，先查询原操作与当前池。查询不存在时可原键原载荷重试；已有验证中或未知记录时禁止自动重发模型。4xx 明确拒绝后可刷新配置重新操作。

从同济 AGI 切换到华为云 MaaS 时，旧槽位及历史回执可查询。已经录入的旧密钥不会解密用于华为云运行或启用验证。切换前排空在途调用，完成所有实例的出站切换后，在管理后台替换旧槽位或添加华为云密钥，并用合成账本核对问答与分类。回退期间暂停所有新发，避免将华为云密钥发送给旧上游。

## 服务端交接

`AiModelCredentials.candidates(tx)` 在环境分配锁内读取并解密托管池，返回原有供应商、模型、槽位、密钥及配置版本快照。调用方须 `await`，并传入授予发送资格的同一事务，使停用/替换与发送分配有可验证顺序。`enabled()` 保留全局暂停开关，`rejected()` 只记录固定失败事件。所有运行时调用移除环境默认池和固定槽位逻辑。

#148 已合入 main，分类受理和执行器均在原事务中等待此凭据接口，与问答共用环境席位及预算。分类扫描宽度随已启用密钥数量变化；配置不可读时仍保留已持久化决策的本地恢复通道，实际新发继续失败关闭。`AI_CLASSIFICATION_ENABLED` 默认关闭，目标环境的真实分类联测仍由 #149 记录。

验证成本进入原有 `ai_model_calls` 和环境预算，使用独立 `credential_validation` 类型、验证专用有界预留和零用户积分报价。验证席位与运行调用按密钥身份互斥。数据库结构以 Prisma 模型和迁移为唯一来源。配置与恢复步骤见[运行手册](../runbooks/小禾托管密钥.md)。
