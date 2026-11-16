# 接口交接：统计报表 Excel 导出（#78）

**状态**：随 #78 合入，供前端与 #79/#80 接入
**权威契约**：`docs/specs/spec_06_统计报表导出契约.md`——字段、快照、文件格式、上限与失败语义以该文件为准。本文件记录交接信息、可复现示例与对接方需要知道的行为边界，不复述完整契约。
**归属 issue**：后端 #78（EPIC-8 / #11，US-504）。本文件只记录 xlsx 侧；PDF 见 [`issue-79-pdf-report.md`](issue-79-pdf-report.md)，Android 保存/分享由 #80 交付，完整 US-504 需两种真实文件与 App 闭环。

## 1. 可用能力

| 项 | 值 |
|---|---|
| 方法与路径 | `GET /reports/statistics` |
| 查询参数 | `format`（`xlsx`；PDF 见 #79 交接说明）、`period`（`month`/`year`）、`year`、`month`（仅月度） |
| 鉴权 | 与全站一致，`Authorization: Bearer <accessToken>` |
| 请求体 | 不接受。带请求体、chunked 或非零 `Content-Length` 均返回 `400 INVALID_REQUEST` |
| HEAD | 显式拒绝，不进入生成流程。会话校验在前：无/无效令牌返回 `401`，已认证请求返回 `405` |
| 变更性质 | **新增路由**。不修改既有 `GET /statistics/*` 的字段、`{ data }` 包装或错误结构 |
| 旧版本兼容 | 旧实例无该路由，返回 `404`；客户端按能力缺失处理，不显示「没有数据」 |
| 联调前置 | 已合入 #74、#75；只使用服务端解析的本人身份，不接受任何归属参数 |

## 2. 请求与响应

参数全部位于 query。省略 `year`/`month` 时按 Asia/Shanghai 取当前周期；显式月度需要 `year` 与 `month`，年度只接受 `year`。

```bash
curl -s "$BASE/reports/statistics?format=xlsx&period=month&year=2026&month=12" \
  -H "Authorization: Bearer $TOKEN" \
  -o campus-ledger-report-2026-12.xlsx
```

成功响应为完整二进制文件，**不经过** `{ data: ... }` 包装：

```http
HTTP/1.1 200 OK
Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
Content-Disposition: attachment; filename="campus-ledger-report-2026-12.xlsx"
Content-Length: <实际字节数>
Cache-Control: no-store
X-Content-Type-Options: nosniff
```

文件名由服务端生成：月度 `campus-ledger-report-YYYY-MM.xlsx`，年度 `campus-ledger-report-YYYY.xlsx`。

### 2.1 工作簿内容

固定三张工作表，全部数据单元格为**文本**，不包含公式、宏、自动超链接或外部引用：

| 工作表 | 内容 |
|---|---|
| 汇总 | 标题、周期（如 `月度 2026-12` 或 `年度 2026`）、起止业务日、生成时间（UTC ISO 8601）、收入、支出、结余 |
| 分类 | 收支方向、分类名称、分类金额、同方向总额、占比；收入与支出分别以各自总额为分母，含「未分类」 |
| 趋势 | 业务日（月度，至多 31 行）或月份（年度，固定 12 行）、收入、支出、结余；空节点补零 |

- 金额为两位小数规范元文本，保留大额最后一分；占比由整数万分比转为两位小数文本，不经过浮点金额。
- 分类按金额降序、分类标识升序、未分类末位（沿用 Spec 08）；同名分类不合并，报告中按行保留。
- 空周期仍保留分类表头，趋势输出完整零节点；数据库失败不会生成伪造空报表。

## 3. 资源上限与并发

| 资源 | 行为 |
|---|---|
| 并发 | 每进程最多 2 个在途导出，同一用户最多 1 个；不排队，超限 `429 RATE_LIMITED` |
| 分类 | 最多 1,000 行；数据库取 1,001 行识别溢出 |
| Excel | 总行数最多 1,050 行（含表头） |
| 文件 | 最多 2 MiB；越界返回 `422 REPORT_LIMIT_EXCEEDED`，不截断 |
| 时间 | 快照事务 5 秒、聚合语句 4 秒、生成 15 秒、入场至发送完成 45 秒 |

生成在可终止的工作线程内完成，生成结束后才设置文件响应头。整个文件只保留在本次请求的有界内存中，服务端不写临时文件、不提供公开下载地址或持久缓存。

## 4. 失败与重试

| 状态 | 错误码 | 触发 |
|---|---|---|
| `400` | `INVALID_REQUEST` | 未知/重复/空值/空白参数、未支持格式、非法周期、请求体 |
| `401` | `AUTHENTICATION_FAILED` | 无令牌、会话撤销/过期、账号禁用；发送前复核失败同样只返回 401 |
| `405` | `HTTP_ERROR` | 已认证请求对该路由发起 HEAD；无/无效令牌先返回 `401` |
| `422` | `REPORT_LIMIT_EXCEEDED` | 分类超过 1,000 行；行数与 2 MiB 上限作为生成边界的防御性复核 |
| `429` | `RATE_LIMITED` | 进程或用户并发槽已满（带 `Retry-After: 1`），跨格式共用 |
| `503` | `SERVICE_UNAVAILABLE` | 快照读取、会话复核、生成超时/失败或依赖不可用；不发送文件头或文件字节 |

发送前失败一律走统一 `{ error: { code, message } }`。发送开始后断流或取消会终止传输，客户端必须把截断文件视为失败并重新请求。读接口天然幂等，重试无副作用；503 不表示「没有数据」，不得渲染为零报表。

## 5. 对接方

| 角色 | 责任 |
|---|---|
| 后端作者 | 实现与 Spec 06 一致；变更时更新本文件与 Spec；MR 链接本文件 |
| 前端/App 作者 | 按二进制响应处理，不用 JSON 解析；保存/分享生命周期由 #80 按 Spec 06 §4.1 实现 |
| 评审人 | 核对二进制边界、权限、快照、上限与失败路径，确认未夹带既有 JSON 接口变更 |

## 6. 联调状态

| 阶段 | 状态 |
|---|---|
| xlsx 后端与契约 | 完成（#78 分支，待合入 `main`） |
| PDF | 由 #79 交付，见 [`issue-79-pdf-report.md`](issue-79-pdf-report.md) |
| Android 下载/保存/分享 | 未交付（#80）；临时文件与分享副本生命周期见 Spec 06 §4.1 |
| 切换判据 | `main` 含 #78，且该路由返回 200 与可打开的三表 xlsx |

## 7. 变更记录

| 日期 | 变更 | 关联 |
|---|---|---|
| 2026-11-15 | 新增 `GET /reports/statistics`，交付 xlsx 三表、单快照、并发/资源上限与二进制响应 | #78 |

## 8. 与其他文档的关系

- 本文件是**交接说明**，不是契约。字段与生命周期边界只在 Spec 06 定义，分类口径只引用 Spec 08。
- 验证步骤见 [`docs/runbooks/统计报表导出验证.md`](../runbooks/统计报表导出验证.md)。
- 命名与目录规则见 [README](README.md)。
