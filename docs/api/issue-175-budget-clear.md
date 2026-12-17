# #175 预算清除接口交接（D-13，后端）

关联 [#175](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/175)（《青禾记账 App 甲方验收缺陷清单 v1.2》D-13）。本批只交付**后端清除能力与契约**；客户端清除入口与弹层安全区修正由后续前端交付，本批不修改 `app/`。预算周期、金额与并发规则以 [Spec 04](../specs/spec_04_周月预算设置契约.md) 为准（本批补充 §2.5–2.6、§3.8–3.9、§4 与 §6），进度读取沿用 [Spec 07](../specs/spec_07_预算进度查询契约.md)。实现入口：[budgets.controller.ts](../../server/src/budgets/budgets.controller.ts)、[budgets.service.ts](../../server/src/budgets/budgets.service.ts)、[budget-input.ts](../../server/src/budgets/budget-input.ts)。

## 能力与请求

**清除预算 = 删除该周期的预算设置行，不是把金额写成 0。** 零元仍是已设置的有效预算（每笔支出都会超支），与未设置不同。

```http
DELETE /budgets?period=month&start=2026-12-01
Authorization: Bearer <accessToken>
Idempotency-Key: <32–128 位 URL 安全字符，本次操作随机生成>
x-budget-version: 3
```

- `period`、`start` 与 `GET /budgets` 相同（Asia/Shanghai 业务日，`start` 必须是周周一或月一日）；只允许这两个查询参数，不允许请求体。
- `x-budget-version` 是用户当前读到的预算版本（十进制正整数，不接受前导零、符号或空白）；前端先 `GET /budgets` 取得 `budget.version`，再带该版本发起清除。
- `Idempotency-Key` 缺失或格式非法返回 `400 / INVALID_IDEMPOTENCY_KEY`；键与原操作语义绑定，重试必须复用原键与原请求，新的逻辑操作必须换新键。

成功响应 `200`，带 `Cache-Control: no-store`：

```json
{ "data": { "period": "month", "start": "2026-12-01", "end": "2027-01-01", "budget": null } }
```

随后重新读取 `GET /budgets?period=month&start=2026-12-01` 得到未设置状态（`budget: null`，进度 `remaining`、`ratioBps` 为 `null`，`overBudget: false`），界面据此回到「当前未设置」。清除后继续记账不会触发 0 元预算的超支。

## 失败与重试

| 结果 | 处理 |
|---|---|
| `200` | 清除成功；界面回到「当前未设置」并刷新预算进度 |
| `400 / VALIDATION_ERROR` | 周期、`start`、版本头或请求体不合法；修正后用新操作身份重新发起 |
| `400 / INVALID_IDEMPOTENCY_KEY` | 缺少或非法幂等键；修正请求，未知提交仍按原操作身份确认 |
| `401 / AUTHENTICATION_FAILED` | 会话无效，按登录流程处理 |
| `404 / NOT_FOUND` | 使用新键清除时该周期没有预算（未设置或已被清除）；读取当前预算确认，不能当作删除成功 |
| `409 / BUDGET_VERSION_CONFLICT` | 重新读取当前预算后由用户决定；若版本不变且持续冲突，保留当前预算并提示稍后再试，不循环提交 |
| `409 / IDEMPOTENCY_CONFLICT` | 同一幂等键被用于不同周期、版本或此前的 PUT；换新键发起新操作，不能把它解释为清除成功 |
| `409 / REQUEST_IN_PROGRESS` | 原请求仍在处理；有界退避后按原键、原载荷重试 |
| `503 / SERVICE_UNAVAILABLE` | 数据库异常或提交结果未知；保留原键与原载荷稍后重放确认，不伪报成功或失败 |

幂等与并发要点：

- 同键同语义重放始终返回首次的 `budget: null` 结果，**即使该周期之后又被重新设置**，也不会再次删除或改动新预算。
- 此前用于 PUT 的幂等键在回执保留期内重放仍按 Spec 04 §3.4 返回首次保存结果（不会重新写入预算，也不代表当前仍有该预算）；前端重放旧 PUT 键后应重新 `GET /budgets` 核对当前状态。
- 清除后再次设置，版本沿该周期历史最大版本 + 1 继续递增（如 v1 清除后重新设置为 v2），不是从 1 重来；旧设备拿着已清除预算的旧版本号不能覆盖或清除新预算。该周期从未设置过时首次成功版本仍为 1。
- 同一账号的 PUT 与 DELETE 由现有写锁串行化；不同键并发删除只有一方成功，其余返回 404 或版本冲突；删除与更新竞争时先取得条件写入权者成功，另一方得到版本冲突或未找到。
- 清除成功在同一事务删除预算行并写入操作类型为 `delete` 的持久证据；证据不随 24 小时回执清理删除，也不保存明文幂等键。

## 兼容性、迁移与回退

- `GET /budgets`、`PUT /budgets` 的请求与成功响应形状不变；`DELETE /budgets` 是新增路由。旧客户端不会调用它。
- 迁移 `20261217180000_budget_delete` 只做兼容结构变更：移除 `budget_operations → budgets` 外键（使预算行可删除而保留操作证据），为 `budget_operations` 增加带默认值 `'put'` 的 `operation` 列，并让 `budget_operations` 直接以外键关联 `users`。不重写既有行；旧服务在新 schema 上仍可启动、读写预算与清理回执（它不认识 DELETE，但默认列与外键都兼容）。
- 回退期间暂停预算写入。旧服务未注册 DELETE 路由和新版没有预算均返回 `404 / NOT_FOUND`，客户端无法仅凭此响应区分。若之前提交结果未知，保持待确认，恢复支持清除的服务后用原键、原载荷确认，再刷新当前预算。联调和恢复步骤见[预算手册](../runbooks/周月预算验证与恢复.md)。
- 真实 MySQL 验证覆盖带既有预算与操作证据升级、逐 DDL 中断后向前恢复、重复部署与模型一致；HTTP 与并发覆盖见 `server/test/budgets/http.spec.ts` 与 `server/test/migration/budgets.mjs`。

## 前端接入提示（后续交付）

- 清除入口放在预算设置弹层（`app/src/screens/home/BudgetSheet.tsx`），仅在 `view.budget` 非空时展示；二次确认后调用 `DELETE /budgets`，成功后关闭弹层或回到「当前未设置」并刷新 `useBudget`；失败按上表处理，`503`/超时保留原键重试，`409 BUDGET_VERSION_CONFLICT` 先重读再让用户决定。
- 不要用「金额留空保存」或「保存 0」代替清除：前者仍提示「请输入预算金额」，后者会得到 0 元预算。
