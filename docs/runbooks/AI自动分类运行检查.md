# AI 自动分类运行检查

关联 [#148](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/148)，目标环境验收见 [#149](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/149)。授权、费用和恢复决策以 [Spec 14](../specs/spec_14_AI账单自动分类契约.md) 为准；本手册不授权生产启用。

## 隔离环境准备

1. 从已包含 #147、#148 的确定提交构建服务。先通过既有迁移入口部署，用运行账号检查三个分类资产及 `ai_model_calls` 的逐表权限；`point_entries` 继续只能 SELECT、INSERT。不得用迁移管理员运行应用。
   所有接收分类、问答或执行预留回收的实例均须升级到兼容版本，混合部署期间保持分类关闭。
2. 使用既有积分激活与角色检查流程。模型凭据按[托管密钥手册](小禾托管密钥.md)验证录入，设置项目日预算。使用 `development` 或 `test` 的真实隔离环境；不得把生产的 `NODE_ENV` 改成 test 来绕过发布流程。
3. `AI_CLASSIFICATION_ENABLED` 默认不配置。仅在隔离验收就绪后设置 true，并检查 `LEDGER_MUTATIONS_ENABLED=1`、积分与模型依赖。模型目的地和定价配置见服务端 `.env.example`，凭据接口见 [#108 交接](../api/issue-108-ai-credentials.md)。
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

1. 温和排空：在各实例保持 `AI_CLASSIFICATION_ENABLED=true` 并设置 `AI_CLASSIFICATION_ACCEPTING=false`，拒绝新任务而继续已受理任务；原键恢复、查询和取消不受影响。该可选开关未配置时沿用原有受理行为，非法值拒绝新受理。紧急停止执行：关闭 `AI_CLASSIFICATION_ENABLED` 或账本停写，保持兼容服务和恢复 worker 存活，核对任务终结、预留释放、原模型席位截止及未知项目成本保留。两种模式及各实例配置一致性需在目标环境演练。#149 的本机验收结果见下文。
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

## #149 本机隔离验收记录

2026-11-30 使用候选 `7663f74740eea14f30f44c5c3949f39a48cf9006`、Node 22.23.4、独占 MySQL 8.4.11 和两个合成账号。应用只监听本机回环。通过正式 HTTP 接口和现有定时 worker 执行，经受保护的测试凭据调用同济 AGI 的 `DeepSeek-V4.1-Flash`。出站探针校验后转交真实 HTTPS 传输，证据只保留计数、用量、状态和费用。真实模型验收通过两轮，下表取第二轮。[本批范围](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/149#note_57557)

### 真实分类与积分

| 合成账号 | 受理时总数／已处理／剩余 | 后台终态总数／成功／剩余 | 积分余额与预留 | 单批上游输入／缓存／输出 token |
| --- | --- | --- | --- | --- |
| A | 4／0／4 | 4／4／0 | 80 → 79，预留 50 → 0，实扣 1 | 369／0／43 |
| B | 2／0／2 | 2／2／0 | 69 → 68，预留 50 → 0，实扣 1 | 235／0／23 |

- A 的 4 个支出候选和 3 个收入候选、B 各方向的 2 个候选均完整送出，含预置与自定义分类。6 笔结果均匹配合成夹具的预期分类。探针在真正出站前核对字段白名单、临时编号、两账号隔离和脱敏。合成电话、邮箱、交易单号及这些测试记录的数据库标识均未出现在出站载荷，金额和日期也在白名单之外。
- A 停止原服务实例后，由本机同一 Node 进程内两个独立服务实例的 worker 并发扫描。等待期间仅在 MySQL 观察状态。完成后按原键和 `latest` 查回同一个任务，重放仍只有一条发送和一条扣分流水。B 查 A 的任务返回 404，A 的范围外账目及 B 的账目在 A 执行期间保持未分类。
- 两批用量均为 `complete`。账目版本各增加一次，金额、收支方向、日期、来源和自由文本一致。6 条编辑审计均能与批次回执关联。两笔流水、预留终结和任务进度均与数据库事实对账一致。B 的起始余额取自既有问答验收结束后，表内只计算分类扣费。

### 本机运行与回退

| 场景 | 操作与结果 |
| --- | --- |
| 逐表授权 | 三张分类表、`ai_model_calls` 与 `ai_model_budgets` 使用 SELECT、INSERT、UPDATE。积分流水使用 SELECT、INSERT。分类关闭时，临时撤掉任务表 UPDATE 使授权提交返回 503，撤掉 SELECT 使新问答返回 503，此时 `/readyz` 仍为 200。分别恢复权限后用原修订和原操作键重试，既有问答得到真实模型 HTTP 200，进入 `succeeded`。 |
| 共享预算 | 同一项目账簿记录一笔问答和两笔分类。将预算调到 ¥2.131656，单独计算任一范围均能容纳下一次模型预占，合计后超限。新分类任务进入 `stopped / budget_limit`，零新增外发、零实扣。 |
| 排空与紧急停止 | 停受理后新键返回 503，B 的原键仍返回 202 并继续完成。关闭主开关后，兼容 worker 将另一件待处理任务终结为 `stopped / service_paused`，释放 50 分预留，未外发。 |
| 到期回收 | 在临时合成夹具中构造已到期的批次和预留，重开兼容服务，数据库先观察到 `failed / deadline`，随后原键 HTTP 查询确认。两种停止演练均没有新增外发，回退前未终结预留为 0。 |
| 旧服务回退 | 排空后在同一个已经迁移的本机库启动分类上线前的服务 `c11766f6b2fefc756668c4ae63e75c4f443b506a`。原任务接口返回 404，账本与积分流水读取返回 200，普通记账返回 201。切回候选后原键仍返回 A 的 4 笔成功与实扣 1 分。 |

### 定向回归与待验项

- AI 单测 6 套共 122 项通过。`npm.cmd run preflight:db:groups -- ai` 通过 73/73 项。定向实库的可控用量场景核对了 100 笔共发 7 次请求，成功 70 笔、实扣 70 分、归零时剩 30 笔。双实例、提交确认丢失、原子回滚、到期回收和已迁移数据库的旧版兼容均有实库覆盖。
- Windows 运行 `npm.cmd run preflight:db:groups -- ai engagement` 时，已有导入奖励用例期望 `not_granted`，实得 `pending`。此时本机 Docker 系统时钟比 Windows 快约 1.6–1.8 秒。事件的可重试时间来自数据库时钟，积分扫描用应用时钟取到期事件，测试紧接确认执行扫描。组合命令结果为失败。将 Node 和 MySQL 放在本机同一 Linux Docker 环境，执行 `npm run preflight:db:groups -- engagement`，33/33 项通过，其中包含原失败用例。
- 项目隔离 ECS 的运行账号权限、模型出站、worker 与部署回退仍待目标环境验收。[#146](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/146) 有可运行版本后，联合核对 Android 发起、离开和重新进入时的原任务恢复。本机结果用于 [#149](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/149) 的阶段交接。正式环境启用及 [#145](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/145) 总验收仍按 [Spec 14](../specs/spec_14_AI账单自动分类契约.md) 执行。
