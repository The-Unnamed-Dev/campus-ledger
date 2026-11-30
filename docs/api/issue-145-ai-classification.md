# AI 自动分类任务接口

总交付 [#145](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/145)，任务底座 [#147](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/147)，本批执行与结算 [#148](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/148)，所属 Epic #97。工程规则见 [Spec 14](../specs/spec_14_AI账单自动分类契约.md)，目标环境验收由 #149 完成，App 页面属 #146。

## 本批可用范围

实现持久任务、目标快照、本人查询、latest、取消、后台模型分类与原子结算。功能默认关闭；隔离环境配置 `AI_CLASSIFICATION_ENABLED=true`、账本写入和积分开关、有效模型凭据与项目预算后可运行。非空任务缺少可用模型配置在受理前返回 503。生产启用仍等待 #149 的环境验收，不由本批自动开启。不能凭 queued 状态宣称已经分类。

主开关开启时可设置 `AI_CLASSIFICATION_ACCEPTING=false` 单独停止新键受理，已有任务继续执行、原键恢复、查询和取消仍可用。该可选值未配置或为true时允许受理，其他值拒绝新受理；主开关false仍停止执行并回收。目标环境演练由 #149 负责。

复用小禾模型传输、密钥池、脱敏、计量、定价及同一个项目预算与席位池。分类专用结构化输入不带问答历史或金额；批次使用独立稳定身份与 `classification_range` 用量范围。积分扣费流水保持旧 `reason=ai_cost`，增加可选 `aiPurpose=classification|question`，旧 App 仍可解析；分类不产生问答奖励。

## 请求

均需要 Bearer 认证，禁止查询字符串和未知请求体字段。操作键接受 32 位小写十六进制或小写 UUID，两种写法归一为无连字符的同一键。取消只接受无请求体或 JSON 空对象，非空 text/plain、二进制及表单请求体均拒绝，不改变任务或预留。

```http
PUT /ai/classification-jobs/{operationId}
Content-Type: application/json
Authorization: Bearer <access-token>
```

```json
{
  "startOn": "2026-11-01",
  "endOn": "2026-11-30",
  "consent": { "accepted": true, "noticeVersion": "classification-v1" }
}
```

日期包含首尾，按账本业务日规则校验。客户端明确展示本次数据范围和费用说明后才能提交确认，不因进入页面或查询状态代替授权。任务键在网络中断、503 或未知结果时保留，查询或同键同载荷恢复，不能自动换键发起。

| 请求 | 响应 |
| --- | --- |
| `PUT /ai/classification-jobs/{operationId}` | 就绪后的非空受理为 202；空任务及已终态重放为 200。默认停用或配置未就绪返回 503。 |
| `GET /ai/classification-jobs/latest` | 本人最近受理任务，无任务返回 `{ "data": null }`。稳定序号保证同毫秒任务仍按受理先后恢复。 |
| `GET /ai/classification-jobs/{operationId}` | 200，本人原任务，不调用模型或扣积分。 |
| `POST /ai/classification-jobs/{operationId}/cancel` | 请求体省略或 `{}`，返回 200，重复操作恢复原终态。关闭弹窗不等于取消。 |

## 响应与进度

沿用统一 `{ "data": ... }` 出口和 `Cache-Control: no-store`。任务对象包括

以下为隔离测试受理的响应示例，生产入口仍停用。

```json
{
  "data": {
    "operationId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "status": "queued", "reason": null,
    "startOn": "2026-11-01", "endOn": "2026-11-30",
    "totalCount": 3, "processedCount": 0, "succeededCount": 0, "skippedCount": 0,
    "remainingCount": 3, "remainingAsOf": "2026-11-28T14:00:00.000Z",
    "chargedPoints": "0", "createdAt": "2026-11-28T14:00:00.000Z",
    "updatedAt": "2026-11-28T14:00:00.000Z", "completedAt": null
  }
}
```

- `operationId`、`status`、`reason`、`startOn`、`endOn`。
- `totalCount`、`processedCount`、`succeededCount`、`skippedCount`。
- `remainingCount`、`remainingAsOf`、`chargedPoints`。
- `createdAt`、`updatedAt`、`completedAt`，未终结时完成时间为空。

`totalCount` 固定为受理时的本人未分类目标，不含后续新增账目。`remainingCount` 从固定目标当前仍存在且未分类的账目读取，会随手工分类或删除改变；不等于总数减本任务成功数。积分量是十进制整数字符串。

新受理时 processed/succeeded/skipped/charged 为零，只有批次事务成功后才增长。后台每批处理最多10笔；手工修改导致跳过时仍保留真实成功数与实际调用费用。空集合直接 `completed / no_entries`，无积分门槛或预留。后台推进无需客户端 GET，也不依赖原登录会话一直存活。

## 失败与恢复

| HTTP / code 或终态原因 | 处理 |
| --- | --- |
| 400 `VALIDATION_ERROR` | 修改参数或重新展示授权说明，拒绝用户 ID、奖励等伪造字段。 |
| 400 `INVALID_REQUEST` | GET 带请求体，或取消带无法解析的非空载荷等传输层非法请求；任务不改变。 |
| 401 既有认证错误 | 重新登录后核对原键。后台任务不依赖原会话持续存活。 |
| 404 | 本人任务不存在，其他用户资源使用相同语义。 |
| 409 `IDEMPOTENCY_CONFLICT` | 原键对应日期或授权载荷不同，恢复原请求核对。 |
| 409 `REQUEST_IN_PROGRESS` | 已有分类或小禾问答，先查询原操作。分类冲突的 `error.details.operationId` 为本人的已有任务键。 |
| 409 `POINTS_INSUFFICIENT` | 非空任务可用积分少于 50，模型调用和预留前拒绝。 |
| 409 `CATEGORY_FALLBACK_REQUIRED` | 补齐本次目标所需方向的“其他”分类后，由用户重新开始。空账不要求分类。 |
| 503 `SERVICE_UNAVAILABLE` | 能力未就绪、门禁关闭、依赖失败或提交未知。保留原键，不能根据 503 推断未受理。 |
| `failed / deadline` | 首批或预留已到期，释放剩余占用，不重发模型。 |
| `failed / outcome_unknown` | 可能已发送且到期无确认结果，保留未知事实，不重发。 |
| `stopped / authorization_revoked` | 受理后授权修订改变，包括从已关闭状态再次明确撤回。 |
| `stopped / account_changed` | 账号停用或安全版本改变。 |
| `stopped / service_paused` | 分类入口或账本修改门禁已暂停。 |
| `stopped / points_exhausted` | 已确认批次后可用积分归零，不再调用下一批；已完成部分保留。 |
| `stopped / budget_limit` 或 `capacity_limit` | 共用项目预算或凭据席位不足，停止且释放预留，不隐式重发。 |
| `stopped / category_unavailable` | 分类候选缺失或等待期间已变化，由用户核对后明确开始新任务。 |
| `stopped / input_too_large` | 一笔账目加完整候选仍超过请求上限，保留原数据，不裁掉候选。 |
| `failed / invalid_output`、`provider_rejected`、`provider_limit`、`credentials_rejected` | 本批不写账、不扣用户积分，已发生调用的项目成本仍记录。 |

受理快照、首次 50 分预留和任务回执在同一数据库事务提交。取消或回收若释放失败，原任务保持待核对，不报告已释放。复用积分对账与 append-only 约束，不增加分类奖励。

仅开启小禾基础授权不会撤回本次分类。服务端在同一用户锁和事务内续接仍有效的分类授权修订；明确撤回（包括已经关闭时再次撤回）仍使旧任务失效，之后开启不复活旧任务。该行为遵守 [Spec 14 §2](../specs/spec_14_AI账单自动分类契约.md#2-本次范围授权与账户状态)。

## 部署与交接

先迁移并给新增任务、目标和批次资产配置最小逐表 DML 权限，积分流水仍限 SELECT、INSERT。新版本问答的账号互斥查询会读取分类任务，不能漏配任务读取权限。保留恢复 worker 与既有积分到期回收。

`/readyz=200` 只证明基础依赖可用，不能替代 AI 资产权限验收。切流前须用实际受限运行账号验证授权开启/撤回、新问答受理与成功结果，核对分类任务资产的 SELECT、UPDATE 及对应写入权限，记录失败后补权恢复的证据。缺权限时保持分类关闭，按 #149 完成发布验收；不能仅凭入口关闭或 readiness 绿灯确认兼容。

所有处理问答授权写入的实例也须包含本次授权续接修复，混合部署期间保持分类关闭。否则旧实例的授权开启仍可能使新实例受理的分类失效。

#147 以兼容方式新增任务资产，本批沿用这些表，没有既有行回填。目标不对活动账目建立外键，既有删除流程可以继续。具体结构以 Prisma 模型为准。回退前保持入口关闭，按 [Spec 14 §9](../specs/spec_14_AI账单自动分类契约.md#9-迁移启用与回退) 终结预留并保留事实；不能删除任务表恢复服务。

自测入口为 `npm run preflight:server` 和 `npm run preflight:db:groups -- migration ai engagement ledger import`。本批真实 MySQL 验证使用合成账号和账目，不读取真实用户数据。#148 与 #149 完成前，公开分类及生产模型配置继续停用。

执行、暂停与回收操作见[自动分类运行检查](../runbooks/AI自动分类运行检查.md)。批次决策只保存目标版本、分类指纹及选择映射，不落盘模型原文或账单副本。网络等待在数据库事务外；发送资格确认未知时不交付模型，已持久化的有效决策只重试本地结算。分类、审计、目标回执、积分和进度在同一事务生效。

发送资格提交后，在交付传输层前持有用户锁重新检查目标版本、未分类状态、原日期范围及完整候选。已变化目标免费跳过，不发送旧文本；部分有效时重建临时序号与相应方向的完整候选。候选集合改变则停止为 `category_unavailable`，不发送旧候选。只有确认原持有者及代际仍匹配且从未交付时才记录 `not_sent` 并释放预算/席位，未知资格确认及失效持有者保持保守事实。

请求缩减或重建始终保留本批初始读取的完整目标/候选标识脱敏集合，包括未入本次缩减载荷、已失效和被剔除方向的标识，不能因过滤目标而恢复备注中的真实ID。

重复JSON对象成员（含转义同名字段）和显式未完成的助手消息不能生成分类决策；任务返回 `failed / invalid_output`，该批不写账、不扣用户积分，已发生调用的项目成本仍保留。每批内部settlement保存成功目标与编辑审计ID的最小关联，和结算同事务提交；不新增对外敏感字段或数据库结构。
