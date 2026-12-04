
# #137 小禾账单授权与模型输入

产品依据与生效规则见 [Spec 11](../specs/spec_11_小禾消费问答契约.md) 和 [#137](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/137#note_54751)。调用小禾问答与读取历史由 [#138](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/138) 交付，App 接入由 #141 交付。

实现见[授权控制器](../../server/src/ai/ai.controller.ts)和[模型输入服务](../../server/src/ai/ai-ledger-input.service.ts)。

本页描述旧客户端协议。新版账号级授权、默认账单年份和向后兼容行为见 [#158 交接](issue-158-app-polish.md)。

## App 接口

以下请求均使用当前账号的 `Authorization: Bearer <token>`。写入使用 JSON。成功返回 `200`、`Cache-Control: no-store` 和统一的 `{ "data": ... }` 结构。响应中的版本是绑定账号或登录会话的服务端令牌，供下次写入原样带回。

| 请求 | JSON 字段 | 行为 |
|------|------------|------|
| `GET /ai/consent` | — | 返回当前授权、北京时间业务年及当前登录会话的前台状态。 |
| `PUT /ai/consent` | `revision`、`granted` | 按基础授权版本授予或撤回，撤回后当前账号此前所有登录会话下的前台授权均失效。 |
| `PUT /ai/foreground` | `revision`、`consentRevision` | 分别使用当前前台版本和基础授权版本。创建新前台会话，替换同登录会话的旧范围。 |
| `PUT /ai/foreground/years` | `revision`、`years` | 当前前台版本下，添加用户明确批准的年份。年份使用互不重复的四位整数。 |
| `PUT /ai/foreground/end` | `revision` | 关闭与版本匹配的前台会话，并清除其额外年份授权。 |

响应示例中的版本为合成数据。

```json
{
  "data": {
    "granted": true,
    "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "currentYear": 2026,
    "foreground": {
      "revision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "active": true,
      "additionalYears": [2025]
    }
  }
}
```

- 启动 App 或从后台恢复时，先获取当前状态。基础授权打开且用户进入小禾时，调用前台启动接口取得新版本，然后发起问答。进入后台时调用关闭接口，并立即在本地结束对话。冷启动和断线恢复均通过启动新版本，使旧范围在服务端失效。
- 前台启动尚未返回时进入后台，仍立即结束本地对话，并用已知版本请求关闭。关闭先提交时，服务端也会轮换未启动的版本，使排队的启动失效。启动先提交时，用该次启动返回的新版本补发关闭。结果未知或关闭返回 `409` 时，先查询状态。仅在账号和登录会话一致、仍处于该次后台切换且未启动新对话时，才用查到的版本补发关闭。#141 联调覆盖两种请求顺序。
- 点开「允许小禾读取账单」前，说明模型会收到本年度的脱敏账单，含分类、商户和备注。用户确认额外年份后才调用年份接口。界面以服务端返回状态显示开关和会话范围。
- `401 AUTHENTICATION_FAILED` 表示当前登录失效。`400 VALIDATION_ERROR` 表示字段无效。`403 AI_CONSENT_REQUIRED` 表示需先开启基础授权。`409 AI_AUTHORIZATION_CONFLICT` 表示版本过期或会话已失效。遇到 `409` 或 `503 SERVICE_UNAVAILABLE` 时重新获取授权状态。重复授权或撤回由用户确认，后台关闭按上述版本恢复步骤执行。过期请求重放不修改当前状态。

## #138 服务端接入

- 通过 `AiLedgerInputService.prepare` 提供已认证的身份、前台版本、当前问题和服务端已持久化的同会话问答。历史按时间顺序传入，并附原先的授权快照。需要按用户确认的日期缩小范围时，提供开始和结束业务日。缺少年份授权时返回 `403 AI_YEARS_REQUIRED`。准备结果中的模型输入只包含账单字段、当前问题和历史，授权快照仅在服务端使用。
- `handoff` 消费一次准备结果，在同账号的撤回和前台操作锁下复核，然后同步调用传输适配器。适配器在返回 `{ response }` 时应已向传输层交付请求。网络等待由 `response` 表达，发生在数据库事务之外。服务端的原问答操作负责处理幂等，用量或服务商结果未知时保留该操作，通过结果查询恢复。收到 `AiHandoffUnknown` 时按可能已发出的调用处理。
- 在写入回答、结算积分前，调用 `authorizeResult` 并传入相同的授权快照。校验可以加入结果事务，在其他业务锁之前执行。撤回、退出、前台会话失效时，按 [Spec 09 §6](../specs/spec_09_签到积分与任务契约.md#6-与小禾额度的交接) 的失败路径处理。
- 对输出序列化后的完整输入做服务商容量判断。应用保留本前台会话全部问答。遇到容量上限时按 Spec 11 提示用户选择日期范围或新对话。出站明细和模型内容不得进入运行日志。

## 部署与检查

先应用 schema 迁移。使用逐表权限的环境，为运行时账号补充 `ai_consents` 与 `ai_foreground_scopes` 上的 `SELECT`、`INSERT`、`UPDATE` 权限。核心账本继续走现有流程。部署回退时保留授权表，真实模型启用后的暂停与在途操作恢复按 Spec 11 和 #112 的部署流程执行。

定向检查使用 `npm run preflight:db:groups -- migration ai`，在隔离 MySQL 上覆盖带数据迁移、恢复、有效账本、授权隔离、两实例撤回竞态和晚到结果。出站数据在测试传输层核对，测试账本全部为合成数据。
