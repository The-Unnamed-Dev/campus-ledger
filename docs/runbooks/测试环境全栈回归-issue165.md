# 测试环境全栈回归（#165 / EPIC-18 S2）

覆盖 US-101（注册登录找回）、US-203（微信账单导入）、US-506（小禾与 AI 分类）、US-801（校园）、US-902（受控备份与账户导出）。

本文只给用例、环境基线与证据要求；各模块的操作细节与失败恢复引用既有手册，不复述。

## 1. 环境基线

| 项 | 值 |
| --- | --- |
| 候选 SHA | `01bc2e4e1d03a32b301c7aab0f55a33eb049134f`（版本 1.1.0 / versionCode 6） |
| App 侧入口 | `https://124.71.191.34:8443` |
| 管理端入口 | `https://124.71.191.34:8443/admin`（302 → `ADMIN_CONSOLE_URL`，默认 `/admin-console/`） |
| 发布目录 | `/opt/campus-ledger-test/releases/<SHA>`，`current` 指向它 |
| 数据库 | 隔离库 `campus_ledger_test`（MySQL 8.4.11，42 条迁移、74 张表） |
| 短信 | `AUTH_PHONE_MODE=aliyun`，白名单单号码（`AUTH_PHONE_TEST_RECIPIENT`），其他号码一律拒绝 |
| 直连注册 | 已关闭（与 `phoneMode=aliyun` 互斥，配置校验强制） |
| 验收 APK | `com.campusledger.acceptance`，versionCode 160，debug 证书，可与正式版并存 |

**与生产的关系**：同机 443 属于生产（`/opt/campus-ledger-prod`，反代 18080）。测试走 8443，两者互不影响；任何用例都不得通过 443 验证测试环境。

## 2. 执行前检查

1. `curl https://124.71.191.34:8443/healthz` → `{"data":{"status":"ok"}}`，`/readyz` → `ready`。
2. `curl -I https://124.71.191.34:8443/admin` → `302` 且 `Location` 指向 `/admin-console/`；浏览器打开 `/admin-console/` 能看到登录页。
3. APK 包名与版本：`com.campusledger.acceptance` / `160`，安装后能打开登录页且不报网络错误。
4. 记录设备与浏览器（§5），未登记的结果不计入验收。

## 3. 用例矩阵

结果列填 `通过 / 失败 / 阻塞 / 延期`，失败与阻塞必须给出原因与证据文件。

### 3.1 US-101 注册、登录、找回

| ID | 步骤 | 预期 |
| --- | --- | --- |
| S2-101-01 | App 用白名单号码注册，输入收到的 6 位码 | 注册成功，自动进入首页，出现 10 个默认分类 |
| S2-101-02 | 同一账号再次注册 | 冲突错误，不产生第二个账号 |
| S2-101-03 | 非白名单号码请求验证码 | 被拒绝，不发送短信 |
| S2-101-04 | 正确账号密码登录 | 200，进入首页 |
| S2-101-05 | 错误密码连续登录 | 失败提示，达到阈值后限流 |
| S2-101-06 | 忘记密码 → 短信重置 → 新密码登录 | 全流程可完成，旧密码失效 |
| S2-101-07 | 退出登录后访问需要鉴权的页面 | 回到登录页，不残留旧数据 |
| S2-101-08 | 注册/登录/找回的幂等：同一 `Idempotency-Key` 重放 | 返回同一结果，不重复建号或重复发码 |

### 3.2 US-203 微信账单导入

| ID | 步骤 | 预期 |
| --- | --- | --- |
| S2-203-01 | 上传微信账单文件，查看预览 | 解析出条数与金额合计，未确认前不入账 |
| S2-203-02 | 预览后确认导入 | 账目落入对应日期，列表与合计同步 |
| S2-203-03 | 同一批次重复确认 | 幂等，不重复入账 |
| S2-203-04 | 预览后退出再进入 | 保留待确认状态，可继续确认或放弃 |
| S2-203-05 | 上传格式错误的文件 | 明确错误提示，不产生半截数据 |

### 3.3 US-506 小禾与 AI 分类

| ID | 步骤 | 预期 |
| --- | --- | --- |
| S2-506-01 | 打开小禾，问一个记账相关问题 | 返回回答（真模型；无凭据时记「阻塞」并引用 #156 证据） |
| S2-506-02 | 触发 AI 分类后离开页面再进入 | 分类任务继续，结果可见，不重复创建任务 |
| S2-506-03 | 核对 AI 给出的分类与账目归属 | 分类落到账目上，可人工改判 |
| S2-506-04 | 双账号交叉验证 AI 外部联调 | 两账号数据互不可见，联调用合成账号 |

### 3.4 US-801 校园

| ID | 步骤 | 预期 |
| --- | --- | --- |
| S2-801-01 | 每日签到 | 积分入账，重复签到当日只计一次 |
| S2-801-02 | 校园领取/兑换 | 扣减正确，库存与余额一致 |
| S2-801-03 | 赛季切换后的进度与排名 | 与积分流水一致 |
| S2-801-04 | 积分核对（流水合计 = 余额） | 完全相等，无浮点误差 |

### 3.5 US-902 受控备份与账户导出

| ID | 步骤 | 预期 |
| --- | --- | --- |
| S2-902-01 | 管理员登录管理端 | 能进入并读到公告列表 |
| S2-902-02 | 管理员申请受控备份 | 产生加密产物，摘要可校验（依赖 backup worker 与 `BACKUP_*` 配置，未配置时记「阻塞」） |
| S2-902-03 | 管理员导出某账户数据 | 生成导出文件，可下载，内容为该账户数据 |
| S2-902-04 | 普通用户直接调用 `/admin/*` 接口 | **403**，不得返回数据 |
| S2-902-05 | Windows 浏览器走完整导出流程 | 5 秒内完成或明确进度提示，不出现超时白屏 |
| S2-902-06 | 备份/导出的审计记录 | 管理端可查到操作人、时间与目标 |

### 3.6 跨模块（验收标准点名）

| ID | 步骤 | 预期 |
| --- | --- | --- |
| S2-X-01 | 手工记账 → 列表 → 当日分期明细 | 金额、分类、分期拆分一致 |
| S2-X-02 | 月/周预算与进度 | 月视图含计划占用，周视图不含 |
| S2-X-03 | 提醒浮层与公告 | 到期提醒可确认，公告可读且已读状态持久 |
| S2-X-04 | 报表导出 | 导出文件与页面数据一致 |

## 4. 分工

**可脚本化（由我执行并留证据）**：S2-101-02/03/05/07/08、S2-203-03、S2-902-04 的接口层断言，以及每次部署后的 `/healthz`、`/readyz`、`/admin` 跳转与静态资源可达性。

**必须人工**：所有涉及真实短信收码、真机界面、辅助功能、多机型、Windows 浏览器的用例。

**引用不重跑**：US-506 的真模型验收证据归 #156；US-902 的备份恢复演练证据归 #167（S8，隔离库）。本清单只引用结论。

## 5. 设备与浏览器登记

| 角色 | 设备/浏览器 | 版本 | 负责 |
| --- | --- | --- | --- |
| 主测机 | 待填 | Android 待填 | 待填 |
| 副测机 | 待填 | Android 待填 | 待填 |
| 辅助功能 | 待填 | 待填 | 待填 |
| 管理端 | 待填（Windows） | 待填 | 待填 |

## 6. 证据格式

```
候选 SHA：<40 位>
Node：22.23.4 / MySQL：8.4.11
环境：test（隔离库 campus_ledger_test，入口 https://124.71.191.34:8443）
设备：<型号> / Android <版本> / APK com.campusledger.acceptance <versionCode> 证书 <SHA-256>
浏览器：<名称> <版本>（管理端）
用例：<ID> 通过|失败|阻塞|延期 —— <证据文件或截图>
缺陷：<#issue>（如有）
```

日志与截图须脱敏：不含令牌、验证码、真实用户数据。

## 7. 重建库或新增迁移后必须补授权

运行时账号 `campus_ledger_runtime` 按最小权限逐表授权。重建库（`DROP DATABASE`）或新增迁移后，新表没有任何授权，表现是接口返回 **503**，日志里是 `code=P2039, driver=1142`（MySQL `command denied`），很容易被误判成功能未配置。

补齐方式（以 root 在目标主机执行，可重复运行）：

```bash
sudo ./deploy/ecs-test/grant-runtime.sh campus_ledger_test campus_ledger_runtime \
  /run/campus-ledger-test-mysql/mysql.sock
```

补齐后应确认 `GET /admin/backup-export/capabilities` 返回 200 且 `accountExport=true`。

## 8. 受控备份与账户导出的三个环境前提

按 `deploy/ecs-test/` 下的模板配置后，仍有三处容易漏掉，且失败现象都指向「功能未配置」，实际原因完全不同：

| 现象 | 真实原因 | 处理 |
| --- | --- | --- |
| 接口 503，审计表 `reason=audit_unavailable` | 主单元 `ProtectSystem=strict`，只允许写 `avatars`；导出/发布/审计目录在只读区 | 加 `20-backup-paths.conf` drop-in，把三个目录加入 `ReadWritePaths` |
| worker 反复 `BACKUP_SOURCE_RECOVERY_FAILED` | `/opt/campus-ledger-backup/backup.sh` 是旧版，不支持 `--worker` / `--recover-worker` | 用与本仓库 `deploy/db-backup/backup.sh` 同版本的副本，单独命名，避免影响生产定时任务 |
| 服务启动即失败：`启用受控备份 worker 时必须同时配置 BACKUP_WORKER_URL、BACKUP_WORKER_TOKEN 和 BACKUP_PUBLISH_DIR` | 配置校验要求三者同时出现 | 要么三者齐全，要么都不配（只开账户导出时不要设 `BACKUP_PUBLISH_DIR`） |

另外 `backup.sh` 会**先停应用单元再导**（`LEDGER_BACKUP_APP`），因此触发备份期间测试 API 会短暂不可用，属预期行为，不是缺陷。

验收证据：备份产物应为 tar 包，内含 `database.sql.gpg`、`avatars.tar.gpg` 与 `manifest`（含 `environment`、`schema`、`source_uuid`、`revision`）；账户导出文件以 `CLAE1` 魔数开头。

## 9. 启用签到积分（S2-801 前置，三处都要满足）

`/engagement/*` 任一接口返回 **503 `SERVICE_UNAVAILABLE`**，而 `/game/campus` 正常，多半不是数据库故障，而是 `PointsService.active()` 的三道前置检查之一没过。三道检查的报错在日志里都是同一句 `ServiceUnavailableException: Service Unavailable`，只能逐项排除。

| 检查 | 不满足时的现象 | 处理 |
| --- | --- | --- |
| `ENGAGEMENT_ENABLED === 'true'` | 全部 503 | 在 `runtime.env` 加 `ENGAGEMENT_ENABLED=true`，重启单元 |
| `engagement_control.started_at` 非空且不晚于当前时刻 | 全部 503 | 见下方「用 UTC 写入」 |
| `point_entries` 只有 `SELECT, INSERT` | 全部 503（自定义文案「积分流水权限未就绪」） | 多余的 `UPDATE`/`DELETE` 必须回收 |

**用 UTC 写入启用时刻。** 服务端时钟取自 `SELECT UTC_TIMESTAMP(3)`，而 MySQL 的 `NOW()` 是会话时区（本机 +08）。用 `NOW()` 写入会让 `started_at` 比服务端时间晚 8 小时，`now < startedAt` 恒成立，接口一直 503：

```sql
-- 正确
UPDATE engagement_control SET started_at = UTC_TIMESTAMP(3) WHERE id = 1;
-- 错误：会晚 8 小时
UPDATE engagement_control SET started_at = NOW(3) WHERE id = 1;
```

**授权必须恰好是追加权限。** 自检把 `point_entries` 上任何 `SELECT`/`INSERT`/`USAGE` 以外的权限（含 `GRANT OPTION`）都判为越权，宁可拒绝服务也不假装配置正确：

```sql
REVOKE UPDATE, DELETE ON `campus_ledger_test`.`point_entries` FROM 'campus_ledger_runtime'@'127.0.0.1';
```

`grant-runtime.sh` 只补「完全没有表级授权」的表，**不会**收窄已有的过宽授权，所以重建库后若发现积分 503，要先看 `SHOW GRANTS` 再决定是补还是收。

启用后应能观察到：签到首日 `granted=true, reward=20`，同日再次签到 `granted=false, reward=0` 且 `checkInId` 不变；积分流水合计等于 `account.balance`。连续天数（`streak`）只统计记账与导入的活动日，签到本身不计入，启用前的账目也不追溯。

## 10. 启用小禾 AI（凭据、出站与积分门槛）

小禾（US-506）和 AI 自动分类（US-506/#156）需要三样东西同时成立，缺任一样都表现为「不可用」，但原因完全不同。

**① 运行配置**（`runtime.env`，改完重启单元）：

| 变量 | 作用 | 缺省表现 |
| --- | --- | --- |
| `AI_CREDENTIAL_ENCRYPTION_KEY` | 凭据入库的加密主密钥，32 字节 base64url | 无法保存凭据 |
| `AI_MODEL_ENABLED=true` | 模型调用总开关 | `/admin/ai-credentials` 返回 `paused: true` |
| `AI_CLASSIFICATION_ENABLED=true` | 自动分类开关（另需 `LEDGER_MUTATIONS_ENABLED=1`） | 分类任务直接 `service_paused` |
| `AI_MODEL_DAILY_BUDGET_YUAN` | 项目侧日预算上限，按元计价 | 不配则模型调用直接 `unavailable`；每次调用按最大 token 保守占用约 ¥2.13，当日剩余额度不足时 `budget_limit` |

**② 凭据**：上游是华为云 MaaS，provider 与模型在代码里写死（`huawei-maas` / `deepseek-v4.1-flash-1017`，端点 `https://api.modelarts-maas.com/openai/v1/chat/completions`），不接受环境变量覆盖。凭据只能由管理员在管理端「小禾密钥管理」录入，服务端会先发一次「仅回复 OK」的校验请求，通过才入库；不通过返回 `state: rejected, reason: credentials_rejected`，不会留下半截凭据。

> 2026-12 之前上游是同济 AGI（`tongji-agi` / `DeepSeek-V4.1-Flash` / `https://agi.tongji.edu.cn/v1/responses`），该网关按来源 IP 限制，云主机调用返回 `403 当前网络环境不支持`，现已整体切换到华为云 MaaS，不再需要 IP 白名单。若部署的是 `01bc2e4` 及更早的版本，仍会打同济端点。

**③ 出站**：API 单元以 `IPAddressDeny=any` 运行，只能经本机中转出网，因此要把 `api.modelarts-maas.com` 加进中转的 `RELAY_ALLOWED_HOSTS`：

```ini
# /etc/systemd/system/campus-ledger-test-sms-proxy.service.d/10-allowed-hosts.conf
Environment=RELAY_ALLOWED_HOSTS=dypnsapi.aliyuncs.com,api.modelarts-maas.com
```

华为云 MaaS 是公网服务，不需要来源 IP 白名单，也不需要上游隧道。加完 `daemon-reload` 并重启中转，用 `curl -x http://127.0.0.1:18082` 打一次带凭据的请求确认返回 200。

**两道独立门槛（项目预算 ≠ 用户积分）**：

- 项目侧预算：每次取得模型发送资格时，按 `AI_MAX_INPUT_TOKENS × 最高输入单价 + AI_MAX_OUTPUT_TOKENS × 输出单价` 保守占用一笔日预算，默认估价下约 ¥2.13（`2_129_920_000` 纳元，`AI_MODEL_PROJECT_COST_NANOS` 可覆盖）。当日剩余额度不足一次占用时任务直接 `failed / budget_limit`，不会调用模型。这占用的是项目成本预算，不是用户积分，也不是每次实际扣费。
- 用户侧积分：发起门槛仍是 30 可用积分（`balance - reserved >= 30`）。实际预留按本次请求序列化后的 UTF-8 字节数动态估算（每 4 字节约 1 个输入 token，按冻结价表中较贵的输入单价向上取整），短问题通常只预留 1 分；结算按真实用量报价，未用预留释放，差额由平台承担。可用积分不足 30 或不足本轮估算时任务直接 `failed / points_insufficient`，同样不会调用模型。
- 新账号初始 0 分，当天签到 20 分 + 手工记一笔账 20 分，待事件消费完成即可达到 30 分门槛（旧任务为导入 20 分，以服务端 `ENGAGEMENT_RECORD_TASK_START_DAY` 是否切换为准）。若验收场景需要更大用量，按真实任务获取积分或走受控发放；不要以「按最大 token 预留 213 分」为由直接写 `point_entries` 补余额。

### 10.1 排查 `ModelArts.81003`

```
HTTP 401 {"error":{"code":"ModelArts.81003","message":"Failed to parse the authentication
information in the request header. ..."}}
```

81003 的语义是**网关解析不出鉴权信息**，发生在验签之前，所以它既不等于「密钥无效」，也不等于「网络不通」。实测可复现的成因只有三类：

1. **token 串被改动**（最常见）。从截图、聊天记录或 OCR 转录长 Key 时，`I`/`l`、`u`/`v`、`w`/`v`、`K`/`k` 这类字符几乎无法用肉眼区分，且**长度往往仍是 86 位**（86 字符正好是 base64url 编码 64 字节），靠长度校验查不出来。判断方法是逐字符 diff 两版串，或直接与控制台队列里的 Key 比对。
2. **Key 与端点区域不匹配**。同一把 Key 打到区域专属接入点（如 `api-ap-southeast-1.modelarts-maas.com`）会返回 81003，打到全局端点 `api.modelarts-maas.com` 才 200。代码里写死的是全局端点。
3. **代理改写了 `Authorization` 头**。若本机或链路上有 TLS 中间人代理，头部可能被改写。

区分方法：直连（`--noproxy '*'` 并清空 `*_PROXY`）与走代理各打一次，若两者返回**完全相同**的错误码，说明代理只是 CONNECT 隧道、没有改头，问题回到第 1、2 类。

对照用的最小验证命令（控制台示例，注意 `chat_template_kwargs.thinking=false` 是必须的）：

```bash
curl -X POST 'https://api.modelarts-maas.com/openai/v1/chat/completions' \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $MAAS_API_KEY" \
  -d '{"model":"deepseek-v4.1-flash-1017","messages":[{"role":"user","content":"只回复：连通"}],
       "stream":false,"max_tokens":16,"chat_template_kwargs":{"thinking":false}}'
```

返回 `choices[0].message.content` 为「连通」即凭据与端点都正确。凭据录入时服务端会自己发一次「仅回复 OK」的校验请求，结果直接体现为管理端的 `state: applied` 或 `state: rejected`。

## 11. 已知限制（执行前必读）

1. **短信只有一个白名单号码**。每个新账号消耗一条真实短信，双账号场景需两次收码。非白名单号码会被服务端拒绝，这是设计而非缺陷。
2. **直连注册默认关闭**，正常情况无法用 `dev-registration` 造账号，所有账号必须走短信注册。若验收需要第二个普通账号（S2-902-04 越权、S2-506-04 双账号隔离）而白名单号码不在手上，可临时开启：把 `AUTH_PHONE_MODE` 改为 `disabled`、`AUTH_DIRECT_REGISTRATION` 改为 `enabled`、注释掉 `AUTH_PHONE_TEST_RECIPIENT`（`phoneMode` 非 `aliyun` 时保留该变量会触发配置校验失败），重启后 `POST /auth/dev-registration` 传 `{account,password}`。**验完必须立刻还原并重启**，否则短信链路在无人察觉的情况下被绕过。配置校验要求 `directRegistration` 与 `legacyPhoneWritesDisabled` 互斥，所以两步必须同时改。
3. **AI 相关用例依赖已录入的模型凭据**。2026-12-06 起测试环境已配置 `AI_*` 与华为云 MaaS 凭据（见 §10），S2-506-01/02/03 可正常执行；重建库或清空 `ai_managed_credentials` 后会退回「无凭据」状态，需由管理员重新录入。凭据录入前的结论只能记「阻塞」，不得记「通过」。
4. **管理端路径是 `/admin-console/`**，不是 `/admin/`：后者是接口前缀。用 `/admin` 进入会 302 跳转，属正常行为。
5. **测试环境与生产同机**。任何操作都不得改动 `/opt/campus-ledger-prod`、`/etc/campus-ledger-prod`、生产库 `campus_ledger_prod` 与 443 站点配置。
