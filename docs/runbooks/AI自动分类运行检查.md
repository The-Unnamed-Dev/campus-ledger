# AI 自动分类运行检查

关联 [#148](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/148)，目标环境验收见 [#149](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/149)。授权、费用和恢复决策以 [Spec 14](../specs/spec_14_AI账单自动分类契约.md) 为准；本手册不授权生产启用。

## 隔离环境准备

1. 从已包含 #147、#148 的确定提交构建服务。先通过既有迁移入口部署，用运行账号检查三个分类资产及 `ai_model_calls` 的逐表权限；`point_entries` 继续只能 SELECT、INSERT。不得用迁移管理员运行应用。
   所有接收分类、问答或执行预留回收的实例均须升级到兼容版本，混合部署期间保持分类关闭。
2. 使用既有积分激活与角色检查流程。模型凭据通过受保护配置注入，设置受控配置版本和项目日预算。使用 `development` 或 `test` 的真实隔离环境；不得把生产的 `NODE_ENV` 改成 test 来绕过既有模型门禁。
3. `AI_CLASSIFICATION_ENABLED` 默认不配置。仅在隔离验收就绪后设置 true，并检查 `LEDGER_MUTATIONS_ENABLED=1`、积分与模型依赖。既有模型目的地、凭据槽位和定价配置见服务端 `.env.example`。
4. 用两个合成账号验收[接口交接](../api/issue-145-ai-classification.md)，检查后台进程保持存活。发起后停止客户端查询，从数据库或重新登录后的原键核对已提交进度。
5. 分类仍关闭时，用实际受限运行账号开启小禾授权并发起一次新问答，核对受理及成功终态；不能只看 `/readyz`。分类任务表缺 SELECT 会影响既有新问答，缺 UPDATE 会使授权续接失败。补权后按原修订/操作键重试核对，并将实际环境结果记入 #149，不能以本机模拟模型的准入检查代替线上成功问答。

## 无敏感数据的核对

只核对任务状态、计数、批次身份和费用；不要复制账单文本、分类名称、请求体、响应原文或凭据到日志与 issue。

```sql
SELECT state, reason, COUNT(*) AS jobs
FROM ai_classification_jobs GROUP BY state, reason;

SELECT state, COUNT(*) AS batches, MIN(expires_at) AS earliest_deadline
FROM ai_classification_batches GROUP BY state;

SELECT scope, dispatch, usage_status, COUNT(*) AS calls, SUM(budget_charge) AS occupied_nanos
FROM ai_model_calls GROUP BY scope, dispatch, usage_status;

SELECT COUNT(*) AS overdue_reservations
FROM point_reservations WHERE state = 'pending' AND expires_at <= UTC_TIMESTAMP(3);
```

在同一原键查询结果中核对成功、跳过、实扣和核对时间。用量汇总须包含 classification_range 与既有问答范围；不可仅统计问答关联表。

成功批次的settlement含最小 `audits` 关联（entryId、auditId），可逐笔核对编辑审计，区分同一账目的多次分类。历史回执无此字段仍保留原含义；只核对标识，不复制账单原文。明确未发送的用量记录为not_sent、预算为0，可能已发送或资格确认未知的记录不能人工改为not_sent。

## 暂停、异常与恢复

1. 温和排空：在各实例保持 `AI_CLASSIFICATION_ENABLED=true` 并设置 `AI_CLASSIFICATION_ACCEPTING=false`，拒绝新任务而继续已受理任务；原键恢复、查询和取消不受影响。该可选开关未配置时沿用原有受理行为，非法值拒绝新受理。紧急停止执行：关闭 `AI_CLASSIFICATION_ENABLED` 或账本停写，保持兼容服务和恢复 worker 存活，核对任务终结、预留释放、原模型席位截止及未知项目成本保留。两种模式及各实例配置一致性由 #149 的目标环境负责人演练，本MR只提供能力和本地证据，不执行ECS变更。
2. 发送前事务确认丢失时查询原批次，不手动重新调模型。已保存 ready 决策会在原截止前重试本地提交；sending 且无持久决策的批次按原截止终结。不要改 deadline、重置 state、清空预算或更换批次身份。
3. 关注 `AI_CLASSIFICATION_SCAN_UNCONFIRMED`、`AI_CLASSIFICATION_BATCH_UNCONFIRMED`、`AI_CLASSIFICATION_RECOVERY_UNCONFIRMED` 与既有用量/积分对账日志。先检查数据库连接、运行权限和配置，再核对原事实。不得据异常日志宣称已退款或已成功。
4. 如需回退不支持分类的旧服务，先按 [Spec 14 §9](../specs/spec_14_AI账单自动分类契约.md#9-迁移启用与回退) 排空和核对。保留任务、批次、目标、用量与积分事实，不删表、不撤销已确认分类。

## 本地验证

使用本机独占 MySQL 临时实例和模拟上游执行：

```powershell
npm.cmd run preflight:server
npm.cmd run preflight:db:groups -- migration ai engagement ledger import
```

新执行套件注册在 ai 分组，覆盖批次费用、版本竞争、原子回滚、双实例、未知发送与后台恢复。真实模型与 Android 端验收由 #149、#146 独立记录，不用模拟测试替代。
