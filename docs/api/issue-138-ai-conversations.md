
# #138 小禾消费问答

交付范围见 [#138](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/138)，实现见[问答控制器](../../server/src/ai/ai-conversation.controller.ts)和[编排服务](../../server/src/ai/ai-conversation.service.ts)。模型、授权和恢复规则见 [Spec 11](../specs/spec_11_小禾消费问答契约.md#6-模型接入和上线前置)。[授权接口](issue-137-ai-consent.md)负责授权、前台版本和额外年份。#138 的问答使用同一前台版本。

## HTTP 接口

所有接口使用当前账号的 `Authorization: Bearer <token>`。成功响应为 `200`、`Cache-Control: no-store` 和 `{ "data": ... }`。写入使用 JSON。

| 方法和路径 | 参数与结果 |
| --- | --- |
| `PUT /ai/conversations/current` | 提交 `{ "foregroundRevision": "…" }`。返回 `{ id, createdAt }`。同一前台版本重复调用返回同一会话。 |
| `GET /ai/conversations` | 查询本人会话，每页最多 20 项，最近创建排在前面。返回 `{ items, nextBefore }`。有下一页时把游标原样放进 `?before=…`。 |
| `PUT /ai/conversations/{id}/operations/{operationId}` | 提交 `{ question, dateRange? }`。首个请求开始一轮问答。同键同载荷返回原操作，接受后的结果始终沿同一键查询。 |
| `GET /ai/conversations/{id}/operations/{operationId}` | 查询原操作。本人在原登录会话内可查询处理中或失败操作。已完成的答复可以由同账号再次登录后查询。 |
| `PUT /ai/conversations/{id}/operations/{operationId}/cancel` | 使用空请求体或 `{}` 取消已受理的问答。返回最终状态或并发先提交的成功结果。取消使用原登录会话。 |
| `GET /ai/conversations/{id}/operations` | 本人历史中每页最多 20 条成功问答，按 `position` 倒序。返回 `{ items, nextBefore }`，用 `?before=…` 查询下一页。 |

会话 ID 是服务端返回的 32 位小写十六进制字符串。每次用户明确提问时，App 生成新的随机 `operationId`，可用小写 UUID 或 32 位小写十六进制，并在状态未确认时保留原键和原载荷。问题上限为 4000 个 UTF-16 代码单元，服务端去掉首尾空白并做 NFC 规范化。检测到模型凭据格式时返回参数错误。可选 `dateRange` 使用 `{ startOn, endOn }`，格式为 `YYYY-MM-DD`，含起止业务日。跨年范围应先用授权接口确认年份。

正常顺序是查询授权、进入前台、创建问答会话、提交首问和同会话追问。开启新前台版本后再创建新会话。结束前台按 #137 的接口和恢复规则执行。

合成账本的已完成问答示例。

```json
{
  "data": {
    "operationId": "a13fe0380d9a4c9b986e06956aa65152",
    "position": 1,
    "status": "succeeded",
    "reason": null,
    "question": "本月共花了多少？",
    "dateRange": null,
    "createdAt": "2026-11-26T05:00:00.000Z",
    "expiresAt": "2026-11-26T05:01:30.000Z",
    "completedAt": "2026-11-26T05:00:02.204Z",
    "answer": {
      "text": "11 月的测试账单有一笔 18.00 元的支出。",
      "basis": { "month": "2026-11", "years": [2026], "dateRange": null }
    }
  }
}
```

`basis` 中的月份和日期范围供 App 按本人权限打开账单。模型文本按普通文本显示。查询历史或账单依据的过程不调用模型。

## 操作状态与恢复

| `status` | App 行为 |
| --- | --- |
| `pending` | 保留原操作，查询状态。用户可取消。 |
| `succeeded` | 显示已持久化回答，相同键可以恢复。 |
| `cancelled` | 停止等待。 |
| `failed` | 按 `reason` 提示用户处理。再次提问由用户明确发起。 |
| `unknown` | 提示本轮没有可确认的答复。保留原身份，查询和重复提交原操作均不会再次调用模型。 |

`input_too_large` 提示缩小日期范围或开始新会话。`years_required` 提示先明确确认所需年份。`authorization_lost` 提示刷新授权。`unavailable`、`credentials_rejected`、`provider_rejected`、`provider_limit` 和 `invalid_answer` 显示相应不可用或繁忙提示。`deadline` 表示本轮在取得发送资格前已到期。`outcome_unknown` 表示上游结果无法确认。

未登录返回 `401`。非本人会话或不可见的原操作返回 `404`。新增问题前撤回基础授权返回 `403 AI_CONSENT_REQUIRED`。前台版本失效、不同载荷重用原键或同会话已有进行中的其他提问返回相应 `409`。收到 `503`、连接中断或回包丢失时，先查询原操作。若查询暂未找到且用户要继续，可用同键同载荷重新提交，服务端仍以原键判重。

## 运行与交接

- 先部署 #138 迁移，再升级服务。逐表授权环境给 `ai_conversations`、`ai_question_operations` 增加 `SELECT`、`INSERT`、`UPDATE`。迁移与旧服务兼容，失败后按 [数据库迁移手册](../runbooks/数据库迁移.md)核对并向前恢复。
- 隔离环境使用 `NODE_ENV=development` 或 `test`，显式开启 `AI_MODEL_ENABLED=true`。在受保护的运行配置注入 `AI_MODEL_DEFAULT_KEY_1` 至 `AI_MODEL_DEFAULT_KEY_3`。用 `AI_MODEL_ACTIVE_SLOT` 选择 `1`、`2` 或 `3`，并用非秘密的 `AI_MODEL_CONFIG_VERSION` 标记配置版本。服务启动时从进程环境读取配置，滚动切换时核对各实例已使用新版本。生产模式在本批保持停用。
- 验证到 `agi.tongji.edu.cn:443` 的 TLS 出站。现有 ECS 服务仅允许回环时，使用只放行该目的地的回环 HTTPS CONNECT 代理。保留 TLS 校验，通过 `NODE_USE_ENV_PROXY=1` 和所在环境的 `HTTPS_PROXY` 接入。
- 暂停时停用各实例的 `AI_MODEL_ENABLED`，排空已接手请求。原会话、原操作和调用事实保留在数据库。回退、到期查询和恢复使用原操作，不重发结果未知的请求。
- 调用记录保留供应商、模型、非秘密配置版本、发送资格时间、授权范围以及报告的输入和输出 token。发送资格已持久化但传输结果不明时属于可能调用。缺失用量保持空值。#139 可依原操作核对这些事实。在 [answer 保存事务](../../server/src/ai/ai-conversation.store.ts)内用服务端生成的内部问答 ID 作为可信身份。#140 接入结果事务和积分预留后再开启完整业务能力，#141 负责 App 与目标环境验收。

启用含费用门禁的后端须按 [#139 交付说明](issue-139-ai-model-usage.md) 配置预算，轮换方式和新增操作原因在该文核对。

定向验证使用 `npm run preflight:db:groups -- migration ai`。默认注入可控上游，验证多实例和故障边界。在独占测试环境通过进程配置注入三把测试密钥并设 `CAMPUS_LEDGER_AI_LIVE=1`，同一命令追加真实供应商的合成账本验收。
