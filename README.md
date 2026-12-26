# 青禾记账（Campus Ledger）

青禾记账（Campus Ledger）**唯一代码仓库**（monorepo）：承载全部可构建产物——**Android 客户端（`app/`）**、**管理后台（`admin/`）**、**服务端（`server/`）**以及**部署与 CI 资产（`.github/workflows/`、`deploy/`、`ci/`、`scripts/`）**。

当前正式发布版本：**v1.1.3（`versionCode 9`）**，正式签名安装包与校验信息见 [GitHub Releases（v1.1.3）](https://github.com/The-Unnamed-Dev/campus-ledger/releases/tag/v1.1.3)；仓库版本号配置位于 [`app/version.json`](app/version.json)，历史构建记录见 [`docs/releases/README.md`](docs/releases/README.md)。

产品文档（需求、用户故事、PRD 原型、会议纪要）在独立文档仓库 `Campus-Ledger-Project-Doc`；本仓库 `docs/` 内的规范、架构决策记录（ADR）、阶段契约（Spec）、后端接口交接说明与运行手册为工程权威。

## 功能概览

### Android 客户端（`app/`）

- **账号与安全**：手机号短信验证码注册/登录/找回密码、改密、手机号换绑与受保护操作（并支持开发/测试免验证码注册模式）、Keychain 安全令牌存储、亮暗主题切换。
- **个人资料与公告**：昵称、学校、年级与私有头像管理；系统公告提示与查看。
- **记账与分类**：手工/快速记账、分期记账、预置与自定义分类、编辑/删除及审计、账单列表多条件筛选与分页、月历收支视图与当日明细。
- **预算与统计报表**：周/月预算设置、进度查询与预算清除；周期收支统计、趋势展示、分类金额占比；Excel 与 PDF 统计报表导出。
- **微信账单导入**：账单文件上传解析、预览与逐条审阅、批量确认入账、个人商户别名记忆。
- **提醒、订阅与计划支出**：提醒偏好设置、分组与条目级当日推迟/批量确认浮层；周期订阅（月/季/年）续费提醒与软删除；计划支出与预算联动、转入账单与软删除。
- **小禾 AI 助手**：消费问答（流式 SSE 对话、按年授权与服务端自由文本脱敏、前台会话管理、积分结算）；AI 账单自动分类（持久后台批量分类任务、进度查询与取消）。
- **激励与青禾校园**：每日签到、连续记账天数、每日任务与积分流水；青禾校园游戏化（5×6 地块记账建楼、同级合成、拆除、同学到访/入住/派工、青禾币产币与天气效果、月度赛季结算及积分兑换）。

### 管理后台（`admin/`）

独立 React + Vite + Ant Design SPA（内存态会话、同源托管、统一列表分页与总数展示），提供四大管理界面：

- **公告管理**：全员公告发布、发布历史与幂等重试恢复。
- **用户管理**：用户检索、注册日期筛选与资料治理。
- **小禾密钥管理**：托管模型凭据验证、轮换与审计。
- **备份与导出**：细粒度权限控制下的受控运维备份触发/取件、单账户限窗加密导出与审计查询。

### 服务端（`server/`）

NestJS 12（ESM）+ Prisma 7 + MySQL 8.4.11，按领域模块化组织：认证、用户与管理员治理、公告、分类、账本/分期/查询统计、预算、导入、报表、提醒/订阅/计划支出、签到积分、青禾校园、小禾 AI（问答/自动分类/密钥托管）、受控备份与账户导出、健康检查等。配套 45 个版本化数据库迁移、全站 `X-Request-Id` 追踪与脱敏日志，以及可按环境启停的功能开关体系（见 [`docs/runbooks/生产功能开关清单.md`](docs/runbooks/生产功能开关清单.md)）。

## 治理与文档入口

**开始任何工作前，先读根目录 [`AGENTS.md`](AGENTS.md)**（治理总纲与开发协作规范：权威顺序、角色权限、贡献流程、preflight、高风险面）。子目录另有局部纪律，只增加约束、不降低总纲：

- [`app/AGENTS.md`](app/AGENTS.md) — 客户端局部纪律
- [`admin/AGENTS.md`](admin/AGENTS.md) — 管理端局部纪律
- [`server/AGENTS.md`](server/AGENTS.md) — 后端与数据局部纪律

常用工程文档导航：

| 文档类别 | 入口 | 说明 |
|---|---|---|
| 架构决策记录（ADR） | [`docs/adr/INDEX.md`](docs/adr/INDEX.md) | ADR-01 ~ ADR-03，单一架构决策的权威来源 |
| 阶段契约（Spec） | [`docs/specs/INDEX.md`](docs/specs/INDEX.md) | Spec 01 ~ Spec 15，领域模型、不变量与恢复契约 |
| 后端接口交接 | [`docs/api/README.md`](docs/api/README.md) | 各后端 issue 交付的接口说明与联调依据 |
| 发布记录 | [`docs/releases/README.md`](docs/releases/README.md) | 正式签名 APK 发布记录与 `index.json` |
| 生产功能开关清单 | [`docs/runbooks/生产功能开关清单.md`](docs/runbooks/生产功能开关清单.md) | 后端运行时与 APK 构建期开关目标配置及核对项 |
| Issue 与 Epic 管理 | [`docs/issue与epic管理.md`](docs/issue与epic管理.md) | Issue/Epic 分级、标签体系与模板 |
| 代码评审与测试 | [`docs/代码评审与测试.md`](docs/代码评审与测试.md) | 测试要求、作者 AI 只读对抗审查、评审清单与对抗性审查 |
| 发布与环境 | [`docs/发布与环境.md`](docs/发布与环境.md) | 环境隔离、发布门禁、版本回滚、凭据与备份 |

## 目录结构

```text
campus-ledger/
├── app/                       ← Android 客户端（React Native CLI，含 version.json 与原生工程）
│   └── AGENTS.md              ← 客户端局部纪律
├── admin/                     ← 管理端 SPA（React + Vite + Ant Design，ADR-03）
│   └── AGENTS.md              ← 管理端局部纪律
├── server/                    ← 服务端（NestJS 12 ESM + Prisma 7 + MySQL）
│   ├── prisma/                ← schema.prisma 与 45 个版本化迁移
│   ├── scripts/               ← 数据库迁移/本地实例与运维 CLI 脚本
│   └── AGENTS.md              ← 后端与数据局部纪律
├── deploy/                    ← 部署与运维资产（ecs-test/、ecs-prod/、db-backup/ 及 Nginx 模板）
├── ci/                        ← DB 检查范围选择、Android 工具链锁文件、安装/刷新脚本、Builder Dockerfile 与回归测试
├── scripts/                   ← 根构建、APK 正式发布、版本号递增脚本及单测
├── docs/
│   ├── adr/                   ← 架构决策记录（README.md 为元规则，INDEX.md 为索引）
│   ├── api/                   ← 后端接口交接说明（README.md 为入口）
│   ├── releases/              ← 正式签名 APK 发布记录与 index.json
│   ├── runbooks/              ← 验证、部署、迁移、备份与恢复操作手册
│   ├── specs/                 ← 阶段契约 Spec 01–15（README.md 为元规则，INDEX.md 为索引）
│   ├── issue与epic管理.md     ← Issue/Epic 分级、标签体系、模板
│   ├── 代码评审与测试.md       ← 测试要求、作者 AI 只读对抗审查、评审清单、对抗性审查
│   └── 发布与环境.md           ← 环境隔离、发布门禁、凭据与备份
├── .github/                   ← GitHub Actions 工作流（workflows/ci.yml）、issue 和 PR 模板
├── .nvmrc                     ← 全仓库统一的 Node 版本（22.23.4）
├── AGENTS.md                  ← 治理总纲与开发协作规范
├── LICENSE                    ← PolyForm Noncommercial 1.0.0 许可证
├── NOTICE                     ← 版权声明与商业授权联系方式
├── package.json               ← 根统一 preflight、发布与版本脚本入口
└── README.md
```

> 目录结构以 [`docs/adr/ADR_01_仓库结构.md`](docs/adr/ADR_01_仓库结构.md) 为准；`admin/` 由 [`docs/adr/ADR_03_管理后台形态.md`](docs/adr/ADR_03_管理后台形态.md) 新增（部分取代 ADR-01 §2.2、§2.5）。
> 构建与自检入口见下文「[本地 preflight 与 CI](#本地-preflight-与-ci)」，要求见根 [`AGENTS.md`](AGENTS.md) 第 6 节。

## 技术栈与版本矩阵

本项目采用以 TypeScript 为主要业务语言的前后端分离架构。客户端与管理后台均为独立前端，通过 HTTPS API（管理后台为同源路径）访问服务端，不直接连接 MySQL。

| 层次 | 技术选择 | 职责与当前状态 |
|---|---|---|
| Android 客户端（`app/`） | React Native + React + TypeScript（RN CLI bare workflow，不使用 Expo） | 手机端界面、状态管理与 API 调用；采用 Reanimated + Worklets 动效方案（[`ADR-02`](docs/adr/ADR_02_Android交互动效方案.md)）；核心业务已交付至 v1.1.3 |
| 管理后台（`admin/`） | React + TypeScript + Vite + Ant Design | 独立管理端 SPA，与 `app/` 不共享代码或令牌，与 API 同源托管（[`ADR-03`](docs/adr/ADR_03_管理后台形态.md)）；已覆盖公告、用户、小禾密钥与备份导出 |
| 服务端（`server/`） | Node.js + NestJS 12（ESM）+ TypeScript | 承载认证、账务、预算、导入、报表、提醒、签到积分、青禾校园、小禾 AI 与受控备份导出等全部业务模块 |
| 数据访问与存储 | Prisma 7（`@prisma/adapter-mariadb` + `mariadb` 驱动）+ MySQL 8.4.11 | 服务端访问数据库、管理数据模型并执行版本化 SQL 迁移（禁止 `prisma db push`） |

### 技术边界

- 使用同一种语言不代表前后端自动共享类型；API 输入、响应及运行时校验须在契约与代码中显式维护。
- `admin/` 与 `app/` 是两套独立前端，不共享组件代码、样式令牌或构建配置。
- Prisma 仅在服务端使用，不替代业务校验、权限检查、数据库约束和事务设计。
- 当前仅交付 Android 客户端；React Native 的跨平台能力不代表已承诺或完成 iOS 支持。
- Android 构建依赖 JDK、Gradle、Android SDK 等原生工具；版本矩阵中的 Kotlin 属于原生工程配套，不代表客户端业务改用 Kotlin + Jetpack Compose。

### 版本矩阵（以各子项目 `package-lock.json` 为准）

| 类别 | 组件 / 工具 | 锁定版本 / 配置 |
|---|---|---|
| 运行时与语言 | Node / JDK | Node `22.23.4`（根 `.nvmrc`、`server/.nvmrc`、`app` engines 对齐） / Temurin JDK `17` |
| 语言 | TypeScript | `6.0.3`（`app/`、`admin/`、`server/` 统一） |
| Android 客户端（`app/`） | React Native / React | `0.88.1` / `19.3.0` |
| Android 客户端（`app/`） | Navigation / native-stack | `7.5.1` / `7.21.0`（`screens` `4.30.0`，`safe-area-context` `5.11.0`） |
| Android 客户端（`app/`） | 动效、图形与原生能力 | `react-native-reanimated` `4.7.2`、`react-native-worklets` `0.13.1`、`react-native-svg` `15.16.1`、`react-native-keychain` `11.0.0`、`react-native-image-picker` `8.3.0` |
| Android 客户端（`app/`） | Jest / ESLint | `29.7.0` / `8.57.1` |
| Android 原生工具链 | Gradle / AGP / Kotlin | Gradle `9.4.1`（wrapper 固定） / AGP `9.2.1`（随锁定的 `@react-native/gradle-plugin@0.88.1`） / Kotlin `2.2.0` |
| Android SDK | compile / target / min | `37` / `36` / `24`（另需 Platform `35`、`37.0`，build-tools `36.0.0`、`37.0.0`，NDK `27.1.12297006`，CMake `3.22.1`） |
| 管理后台（`admin/`） | React / Ant Design / Icons | `19.3.1` / `6.7.1` / `6.3.4` |
| 管理后台（`admin/`） | Vite / Vitest / ESLint | `7.3.8` / `5.1.2` / `9.39.5` |
| 服务端（`server/`） | NestJS | `12.3.2`（ESM） |
| 服务端（`server/`） | Prisma / Driver / MySQL | `prisma`、`@prisma/client`、`@prisma/adapter-mariadb` 均为 `7.10.1`；`mariadb` `3.5.4`；MySQL `8.4.11`（摘要锁定于 `server/scripts/db/mysql-image.json`） |
| 服务端（`server/`） | Jest / ESLint / 文档与图像库 | Jest `30.5.2` / ESLint `10.13.0` / `pdfkit` `0.20.2` / `sharp` `0.35.5` |

## 服务端（`server/`）

### 环境要求

- Node **22.23.4**（见 `server/.nvmrc`）；`server/package.json` 的 `engines` 为 `>=22.23.4 <23`。与客户端、管理端同属 22.x 线，CI 只需一个 Node 镜像。下限不能更低：直接依赖 `@nestjs/schematics@12.0.12`（及其传递依赖 `@angular-devkit/*@22.2.3`）声明 `node: ^22.22.3 || ^24.15.0 || >=26`，低于该范围时 `npm ci --engine-strict` 会以 `EBADENGINE` 失败。
- npm 源须为官方 registry：安装命令加 `--registry=https://registry.npmjs.org`（与 CI 及 `app/` 保持一致）。
- 服务端走 ESM：NestJS 12 与 Prisma 7 的包均为 `"type": "module"`，不要改回 CommonJS。

### 首次准备

```cmd
cd server
copy .env.example .env
:: 编辑 .env，填写 NODE_ENV / PORT / DATABASE_URL，并按需配置功能开关
npm.cmd ci --registry=https://registry.npmjs.org
```

Linux/macOS 使用 `cp .env.example .env` 与 `npm ci --registry=https://registry.npmjs.org`。全部功能开关与默认值说明见 `server/.env.example` 与 [`docs/runbooks/生产功能开关清单.md`](docs/runbooks/生产功能开关清单.md)。

### 常用命令

| 分类 | 命令 | 作用 |
|---|---|---|
| 开发与质量 | `npm run dev` | 生成 Prisma Client 并监听源码改动自动重启 |
| 开发与质量 | `npm run build` | 先 `prisma generate`，再 `tsc --noEmit` 全量类型检查，最后编译到 `dist/` |
| 开发与质量 | `npm run typecheck` | 单独跑类型检查（含 `test/` 与 `prisma.config.ts`，覆盖 `nest build` 编不到的文件） |
| 开发与质量 | `npm start` | 运行编译产物 `dist/main.js`（需先 build） |
| 开发与质量 | `npm run lint` | ESLint 检查（覆盖 `src/`、`test/`、数据库与运维脚本） |
| 开发与质量 | `npm test` | 先运行 `test:migration:unit`，再运行 Jest（ESM 模式，`--experimental-vm-modules` 已写进脚本） |
| 开发与质量 | `npm run test:cov` | 运行 Jest 并输出覆盖率；低于 `jest.config.cjs` 的 80% 基线时失败 |
| 开发与质量 | `npm run verify:statement-timeouts` | 需 `MYSQL_URL` 指向可丢弃实例；用 TCP 代理扣留响应，验证建连后等待有上限且连接池可恢复（见[超时手册](docs/runbooks/数据库超时与就绪.md)） |
| 数据库与迁移 | `npm run db:generate` | 生成 Prisma Client 到 `src/generated/prisma`（不入库，build/test 会自动重建） |
| 数据库与迁移 | `npm run db:validate` | 校验 `prisma/schema.prisma` |
| 数据库与迁移 | `npm run db:migrate:dev` | local 两阶段迁移；先 `-- --create-only --name describe_change`，审阅 SQL 后再应用，带审阅指纹和模型一致性核验 |
| 数据库与迁移 | `npm run db:migrate:deploy` | 显式任务应用已有迁移，有限超时、脱敏、原样传递失败退出码 |
| 数据库与迁移 | `npm run db:migrate:review` | 手工审阅后记录模型、配置、lockfile 与全部迁移的指纹；不是 Owner 批准 |
| 数据库与迁移 | `npm run db:migrate:status` | 核查版本化迁移历史，失败不触发自动修复 |
| 数据库与迁移 | `npm run db:local` | 前台启动本任务独占、可丢弃的 MySQL 8.4.11，运行时/迁移账号分离 |
| 数据库与迁移 | `npm run test:migration:unit` | 运行迁移命令、测试分组及运维 CLI 的单元测试 |
| 数据库与迁移 | `npm run test:migration:light` | 在隔离 MySQL 上运行轻量迁移与生命周期检查 |
| 数据库与迁移 | `npm run test:migration:groups -- <组名...>` | 在隔离 MySQL 上按影响面执行指定测试组 |
| 数据库与迁移 | `npm run test:migration` | 在隔离 MySQL 上执行全量迁移与业务集成检查 |
| 数据库与迁移 | `npm run test:migration:lifecycle` | 核对外部实例资源回收与异常路径清理 |
| 运维 CLI | `npm run account:init` | 本地联调账号初始化（见[注册验证与恢复](docs/runbooks/注册验证与恢复.md)） |
| 运维 CLI | `npm run admin:role` | 管理员角色授予/回收（`admin/` 账号不开放自助注册） |
| 运维 CLI | `npm run admin:backup-perm` | 受控备份与账户导出细粒度权限管理（见[受控备份与账户导出验证](docs/runbooks/受控备份与账户导出验证.md)） |
| 运维 CLI | `npm run avatar:storage` | 私有头像持久化存储目录初始化与校验（见[个人资料与头像](docs/runbooks/个人资料与头像.md)） |

**禁止使用 `prisma db push`**：结构变更只能走版本化迁移，见 [`docs/specs/spec_01_数据库迁移与恢复.md`](docs/specs/spec_01_数据库迁移与恢复.md)。

`db:generate` 与 `db:validate` 只处理 schema，无需 `DATABASE_URL`。迁移命令必须显式提供 `MIGRATION_DATABASE_URL`，不回退到运行时的 `DATABASE_URL`，local dev 还需独立影子库 `SHADOW_DATABASE_URL`。连接与总预算、审阅顺序、一次性库准备和失败恢复步骤见 [`docs/runbooks/数据库迁移.md`](docs/runbooks/数据库迁移.md)。

MySQL 基线在 `server/scripts/db/mysql-image.json` 固定版本与不可变摘要（`8.4.11`）。集成测试实例来源按优先级三选一：`MIGRATION_MYSQL_URL` 指向的外部实例（CI 的 GitHub Actions 服务容器走这条，只借用实例、不接管生命周期，结束时删除自建临时库）、`MIGRATION_MYSQLD` 指向的原生 `mysqld`（由工具创建临时数据目录），以及默认的 Docker 一次性容器。集成测试不读取应用数据库 URL，也不会连接既有 local/test/prod 库；外部实例 URL 禁止携带库名与查询参数，版本非 8.4.11 直接失败。

### 接口约定与安全响应

- 成功响应：`{ "data": ... }`；204 无响应体，不做包装。
- 错误响应：`{ "error": { "code": "...", "message": "...", "details"?: ... } }`。
- 统一错误出口：核心通用错误码为 `VALIDATION_ERROR`（全局校验管道产出）、`NOT_FOUND`（404）、`INTERNAL_ERROR`（500）、`NOT_READY`（仅 `NotReadyException` 就绪探针失败，503）、`SERVICE_UNAVAILABLE`（其余 503）及 `HTTP_ERROR`（兜底其余 4xx 并保留原文案）；各业务域结构化错误码统一定义在 [`server/src/common/errors/error-codes.ts`](server/src/common/errors/error-codes.ts)。
- 响应头与追踪：401 鉴权失败附带 `WWW-Authenticate: Bearer`，限流或处理中冲突返回 `Retry-After`；全站关闭 Express 默认 `X-Powered-By`，为每个 HTTP 响应写入唯一 `X-Request-Id` 并关联脱敏访问/异常日志；敏感业务前缀（`users`、`imports`、`subscriptions`、`planned-expenses`、`game`、`ai` 及管理端备份导出）在解析前设置 `Cache-Control: no-store`。
- 请求校验与错误安全：全局 `ValidationPipe` 拒绝未在 DTO 声明的字段；5xx 响应只回固定笼统文案，不回显内部细节或堆栈，异常 cause 链脱敏后写入日志。
- 业务接口与认证边界：完整接口契约见 [`docs/api/README.md`](docs/api/README.md) 与 [`docs/specs/INDEX.md`](docs/specs/INDEX.md)；账号安全、测试投递、个人资料与私有头像存储准备见 [`docs/specs/spec_02_账号认证与资料边界.md`](docs/specs/spec_02_账号认证与资料边界.md)、[`docs/runbooks/注册验证与恢复.md`](docs/runbooks/注册验证与恢复.md) 与 [`docs/runbooks/个人资料与头像.md`](docs/runbooks/个人资料与头像.md)。

### 健康检查与启动校验

| 端点 | 语义 | 数据库不可用时 |
|---|---|---|
| `GET /healthz` | 进程存活 | 仍然返回 200 |
| `GET /readyz` | 可接收业务流量（含数据库连通性） | 返回 503，`code` 为 `NOT_READY` |

配置在启动阶段校验：`NODE_ENV`（无默认值，必须显式声明 `development` / `test` / `production`）、`DATABASE_URL`（拒绝仍含 `<>` 模板占位符的取值）缺失或 `PORT` 越界等会让进程直接以非零码退出，错误信息只报字段与规则，不回显连接串内容。

### 数据库超时与连接池

| 变量 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `DB_READY_TIMEOUT_MS` | 2000 | 100–30000 | `/readyz` 的探测预算，超出即 503 |
| `DB_CONNECT_TIMEOUT_MS` | 1000 | 100–30000 | 建立单条连接的上限 |
| `DB_POOL_ACQUIRE_TIMEOUT_MS` | 1500 | 100–60000 | 连接池占满或建连失败时的等待上限 |
| `DB_POOL_SIZE` | 10 | 1–50 | 连接池大小 |
| `DB_SOCKET_TIMEOUT_MS` | 30000 | 1000–120000 | 已建连后 socket 无数据可读的最长等待；服务端收了语句不回包时，到期即断开该连接 |

零值、负数、`Infinity` 与非整数会被启动校验拒绝。驱动器在池内建连失败后会重试到 `acquire` 到期，因此 `/readyz` 独立控制超时预算，超时后会把底层真实原因补记到日志（先 `READY_TIMEOUT`，后真实错误码）。

**没有 `DB_QUERY_TIMEOUT_MS`**：驱动把 `queryTimeout` 实现为 `SET max_statement_time`，仅 MariaDB ≥ 10.1.2 支持，在 MySQL 上会导致每次建连以 `ER_TIMEOUT_NOT_SUPPORTED` 失败，因此语句级兜底只能依靠 `socketTimeout`。调参依据、实测数据与排查对照见 [`docs/runbooks/数据库超时与就绪.md`](docs/runbooks/数据库超时与就绪.md)。

日志在写入前统一经 [`server/src/common/logging/redact.ts`](server/src/common/logging/redact.ts) 擦除连接串、账号、密码与邮箱等敏感信息。

## 管理端（`admin/`）

管理端是仓库内的独立前端 SPA（React 19 + Vite 7 + Ant Design 6），覆盖**公告管理**、**用户管理**、**小禾密钥管理**与**备份与导出**四个模块。登录令牌、待确认写操作与幂等键仅保留在页面内存中，不写入 `localStorage` / `sessionStorage`（见 [`docs/adr/ADR_03_管理后台形态.md`](docs/adr/ADR_03_管理后台形态.md)）。

### 本地开发与常用命令

先启动服务端，再安装依赖并启动管理端开发服务器（默认访问 `http://127.0.0.1:5173/`）：

```bash
npm --prefix admin ci --registry=https://registry.npmjs.org
npm --prefix admin run dev
```

开发服务器将 `/auth`、`/admin`、`/announcements` 代理到本机后端（默认 `http://127.0.0.1:8080`，可用 `ADMIN_DEV_API` 覆盖），以保持与生产一致的同源语义。

| 命令 | 作用 |
|---|---|
| `npm --prefix admin run dev` | 启动 Vite 开发服务器（含 API 同源代理） |
| `npm --prefix admin run lint` | ESLint 检查（含 `jsx-a11y` 可访问性规则） |
| `npm --prefix admin test` | 运行 Vitest 单元与组件测试 |
| `npm --prefix admin run build` | `tsc --noEmit` 类型检查并构建静态产物到 `admin/dist/` |
| `npm --prefix admin run verify:build` | 产物校验（入口存在、资源引用可解析、生产构建、无 sourcemap、无浏览器存储调用） |
| `npm --prefix admin run preflight` | 依次执行 lint + test + build + 产物校验 |

### 测试与生产同源托管要点

将 `admin/dist/` 静态托管在同源子路径（如 `/admin-console/`），服务端设置 `ADMIN_CONSOLE_URL=/admin-console/`（`GET /admin` 仅返回 `302` 跳转；未配置时返回 `404`）。API 前缀（`/admin`、`/admin/*`、`/auth`、`/announcements` 等）继续转发给后端。入口页与 SPA 路由响应应设置 `Cache-Control: no-store` 与 `Content-Security-Policy: frame-ancestors 'none'`；`/admin-console/assets/` 对缺失资源直接返回 `404`，命中时返回 `public, max-age=31536000, immutable`。完整部署与校验脚本（`check-admin-static.sh`、`check-security-headers.sh`）见 [`docs/runbooks/华为云测试部署与真机演示.md`](docs/runbooks/华为云测试部署与真机演示.md) 与 [`docs/runbooks/华为云生产环境准备.md`](docs/runbooks/华为云生产环境准备.md)。

## Android 客户端（`app/`）

### 环境要求与 SDK 配置

- Node **22.23.4**（根目录 `.nvmrc` 与 `app/package.json` 的 `engines` 精确锁定同一版本）、Temurin JDK **17**、Android SDK。
- **建议使用全英文短项目路径**（例如 `D:\software-engineering\campus-ledger`），所有父目录也应仅包含 ASCII 字符，以避开 Windows 下的中文路径与长路径问题（详见下文）。
- npm 源须为官方 registry：所有 npm 命令加 `--registry=https://registry.npmjs.org`（npmmirror 缺 RN 0.88 系列包）。

安装 Android Studio 的 SDK Manager（含 Android SDK Command-line Tools）后，在 PowerShell 中配置当前终端（路径按实际安装位置调整）：

```powershell
$env:JAVA_HOME = 'C:\Program Files\Eclipse Adoptium\jdk-17.0.20.101-hotspot'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:Path"
java -version
sdkmanager.bat --licenses
sdkmanager.bat 'platform-tools' 'platforms;android-35' 'platforms;android-37.0' 'build-tools;37.0.0' 'build-tools;36.0.0' 'ndk;27.1.12297006' 'cmake;3.22.1'
```

如使用 `ANDROID_SDK_ROOT`，须与 `ANDROID_HOME` 一致。也可在 `app/android/local.properties` 写 `sdk.dir=C:/Users/<用户名>/AppData/Local/Android/Sdk`（不入库）。模拟器需另外通过 Android Studio Device Manager 安装 API 36 / x86_64 镜像并启动，或连接已启用 USB 调试的 Android ≥ 24 真机；`adb devices` 应显示 `device`。

### 首次构建与日常开发

```powershell
cd app
copy .env.example .env
npm.cmd ci --registry=https://registry.npmjs.org
npm.cmd run lint
npm.cmd test -- --runInBand
npx.cmd tsc --noEmit
npm.cmd run test:config-build
npm.cmd run test:api-http
npm.cmd run test:account-http
cd android
.\gradlew.bat assembleDebug --no-daemon
```

产物：`app/android/app/build/outputs/apk/debug/app-debug.apk`。

上述为 PowerShell 命令（`.cmd` 避免 `npm.ps1` 的执行策略限制）；cmd 中将 `.\gradlew.bat` 写为 `gradlew.bat`，Linux/macOS 使用 `npm`、`npx` 与 `./gradlew`。仅编当前架构可大幅缩短原生编译时间，例如模拟器调试可使用 `gradlew.bat assembleDebug -PreactNativeArchitectures=x86_64`（首次全量约 15–30 分钟，增量 1–3 分钟）。

日常开发命令：

```cmd
cd app
npm start          :: Metro，改 JS/TS 秒级热更新，无需重新 gradle
npm run android    :: 安装到已连接设备/模拟器并启动
```

字体缩放重建与状态栏的设备回归步骤见 [`docs/runbooks/app骨架原生回归.md`](docs/runbooks/app骨架原生回归.md)。Jest 的 screens mock 不能替代真机/模拟器原生回归。

### 构建期配置注入与 API 客户端约定

- 构建期注入：Metro 启动读取 `app/.env`（已有进程环境变量优先），Babel `transform-define` 将配置固化为字面量，并同步参与 Metro/Babel 缓存键与 Gradle `BundleHermesCTask` 输入。修改后重启 Metro 或重新打包即生效。
- 关键环境变量（详见 `app/.env.example` 与 [`docs/runbooks/生产功能开关清单.md`](docs/runbooks/生产功能开关清单.md)）：
  - `API_BASE_URL`：未配置时仅开发默认 `http://10.0.2.2:8080`（Android 模拟器访问宿主机）；生产构建强制公网 HTTPS（拒绝非法主机、凭据、查询/片段与明文 HTTP）。
  - `AUTH_PHONE_SMS`：默认启用手机号短信认证；验收旧环境时可设 `disabled`。
  - `LEDGER_INSTALLMENTS`：默认显示分期入口；验收未启用分期的环境时可设 `disabled`。
  - `AUTH_DIRECT_REGISTRATION`：开发/测试免验证码注册（须与服务端对齐）；生产构建即使设为 `enabled` 也不会启用。
  - `AUTH_RESET_LINK_URL`：旧密码重置链接匹配地址；当前短信模式留空。
- `ApiClient` 行为边界：
  - 路径必须以单个 `/` 开头（否则 `INVALID_PATH`），不对请求做隐式重试。
  - 超时涵盖 token provider、`fetch` 与响应处理；主动取消为 `ABORTED`，超时为 `TIMEOUT`，provider 抛错为 `TOKEN_PROVIDER_ERROR`，均不继续发送等待中的写请求。
  - 请求头按大小写无关覆盖（有 JSON body 时强制单个 `application/json`，provider 非空令牌覆盖调用方 `Authorization`）；序列化失败发送前报 `INVALID_REQUEST_BODY`，真正网络失败报 `NETWORK_ERROR`，均不回显底层请求信息。
  - 401 经 `onUnauthorized` 回调交由认证会话层处理；回调同步抛错或异步 reject 时仍保留原始 HTTP 错误并在 `ApiError.unauthorizedCallbackError` 附带 `UNAUTHORIZED_CALLBACK_ERROR`。非 JSON/非法结构保留 HTTP 状态，分别返回 `INVALID_RESPONSE`（成功响应）或 `UNEXPECTED_ERROR_FORMAT`（错误响应）。
- `npm.cmd run test:config-build` 会连续两次启动真实 CLI 生成生产 bundle 并切换 `API_BASE_URL` 复用缓存，验证最终产物注入值。

### Windows 路径与构建注意

全英文真实路径已通过本项目的 APK 构建、安装和 Android 模拟器运行验证。

CMake 3.22.1 配套的 Windows Ninja 在原生对象文件路径超过 260 字符时会报 `Filename longer than 260 characters`。深层 worktree 中除改用短路径外，也可通过环境变量 `CAMPUS_LEDGER_CXX_ROOT` 将 CMake 编译缓存迁移到短路径目录（已在 `app/android/app/build.gradle` 支持）。中文真实路径和指向它的 ASCII junction 均已复现 autolink 失败；遇到此类问题时请从新建的纯 ASCII 短路径物理 worktree 构建，并重新执行 `npm ci`，不要复制旧的 `node_modules` 或原生构建缓存：

```powershell
git worktree add --detach D:\cl-build <分支名>
cd D:\cl-build\app
npm.cmd ci --registry=https://registry.npmjs.org
# 配置 JAVA_HOME / ANDROID_HOME / .env 后执行构建
cd android
.\gradlew.bat assembleDebug -PreactNativeArchitectures=x86_64 --no-daemon
```

### 版本管理与正式签名发布

版本号唯一来源为 [`app/version.json`](app/version.json)（当前正式发布版为 `v1.1.3` / `versionCode 9`，见 [GitHub Releases](https://github.com/The-Unnamed-Dev/campus-ledger/releases/tag/v1.1.3)），`Gradle` 与发布脚本均只读该文件。升级版本号使用 `npm run version:bump`。

正式签名分发包统一使用 `npm run release:android`（从环境变量读取 keystore、口令与公网 HTTPS `API_BASE_URL`，仅打包 `arm64-v8a` 与 `armeabi-v7a`，缺少密钥或 HTTPS 地址时 Gradle 直接失败），验签后自动向 [`docs/releases/`](docs/releases/README.md) 写入发布记录。详细步骤与交付清单见 [`docs/runbooks/Android正式签名与APK交付.md`](docs/runbooks/Android正式签名与APK交付.md)。

## 本地 preflight 与 CI

推送前跑仓库根的统一入口，它与 [GitHub Actions 工作流](.github/workflows/ci.yml)调用同一组命令（`npm --prefix ...` 转发到各子项目已有脚本，避免两套定义漂移）：

| 命令 | 做什么 | 对应 CI job |
|---|---|---|
| `npm run preflight:server` | server：`lint` + 全部单元测试（含迁移命令单测）+ `build`（内含 `tsc --noEmit`） | `server:verify` |
| `npm run preflight:admin` | admin：`lint` + Vitest 单元/组件测试 + `build` + 产物校验 | `admin:verify`（归档 `admin/dist/`） |
| `npm run preflight:app` | 工具链回归测试 + app `lint` + Jest + `tsc --noEmit` + `test:config-build` + `test:api-http` + Android debug/release build（release 带 JS bundle） | `app:verify`（归档 `app-release.apk`、报告与 `.disk-report.txt`） |
| `npm run preflight:db:light` | 在隔离 MySQL 上验证基础迁移、完整迁移链和模型一致性、重复部署、代表性恢复与外部实例清理 | `db:migration-verify` |
| `npm run preflight:db:groups -- <组名> [更多组名]` | 在隔离 MySQL 上执行指定测试组 | 作者本地按影响面选跑 |
| `npm run preflight:db` | 全量迁移、业务回归与外部实例清理 | `db:migration-full` |
| `npm run preflight` | 后端、管理端、客户端和全量 DB 检查 | 本地完整验证 |
| `npm run test:tooling` | 单独运行 `ci/test/*.test.mjs` 与 `scripts/test/*.test.mjs` 工具链/脚本回归测试 | 包含于 `preflight:app` |

按 [`AGENTS.md`](AGENTS.md#6-推送前自检preflight) 选择范围；DB 影响面按以下 11 个组别覆盖（与 `server/test/migration/suites.mjs` 对齐），发布候选使用全量入口：

| 组名 | 检查范围 |
|---|---|
| `migration` | 基础迁移、完整迁移链和模型一致性、重复部署、代表性失败恢复 |
| `accounts` | 注册、直接注册、会话、密码安全、手机号验证码、个人资料、资料密钥轮换与迁移恢复 |
| `ledger` | 分类与分类写入、账目录入/编辑删除、账单查询与周期统计、PRD 字段、分期事务与迁移恢复 |
| `budget` | 预算设置与进度、预算独立连接池、计划支出（版本/预算占用/转换/提醒）与迁移恢复 |
| `import` | 微信账单导入预览、审阅确认、导入回执、商户别名与迁移恢复 |
| `reminders` | 提醒偏好与分组确认、提醒条目级推迟、订阅与计划支出软删除与迁移恢复 |
| `game` | 青禾校园存档、记账建造、索引补建与迁移恢复 |
| `engagement` | 签到积分、导入/记账活动任务与迁移恢复 |
| `ai` | 小禾授权与出站脱敏、真实问答与恢复、托管密钥与轮换、AI 自动分类任务与批次原子结算、迁移恢复 |
| `backup` | 受控备份触发、细粒度权限、单账户导出、过期清理与隔离恢复 |
| `lifecycle` | 外部实例资源清理与异常路径回收 |

例如：仅影响预算 SQL 时执行 `npm run preflight:db:groups -- budget`；涉及预算 schema 变化时传 `migration budget`，并按对应业务 runbook 补齐旧服务兼容证据。空选或未知组名返回非零退出码。

### 前置与 Android 工具链

| 命令 | 需要什么 |
|---|---|
| `preflight:server` | Node `22.23.4`（根 `.nvmrc`）、`server` 依赖已按 lockfile 安装 |
| `preflight:admin` | 同上；`admin` 依赖已按 lockfile 安装。纯 Web 工程，不需要 JDK/Android SDK |
| `preflight:app` | 同上；工具链回归测试使用 Bash；另需 `JAVA_HOME`（JDK 17）、`ANDROID_HOME`（或 `ANDROID_SDK_ROOT`，含 platform 35、platform 37.0、build-tools 37.0.0 与 36.0.0、NDK 27.1.12297006、CMake 3.22.1 及已接受许可） |
| DB preflight | 三选一：Docker 引擎（自动起一次性 MySQL `8.4.11`）；`MIGRATION_MYSQL_URL` 指向独占同版本 MySQL（CI 用 GitHub Actions 服务容器）；`MIGRATION_MYSQLD` 指向原生 `mysqld`（见[数据库迁移手册](docs/runbooks/数据库迁移.md)） |

Android 构建通过 `scripts/android-build.mjs` 执行前置检查，并调用 `gradlew assembleDebug assembleRelease --no-daemon`（Windows 用 `gradlew.bat`），最后用 `jar tf` 校验 release APK 内确有 `assets/index.android.bundle`。`app/android/gradle.properties` 设置了 `android.builder.sdkDownload=false` 禁止 AGP 隐式联网补装 SDK，工具链不全或缺失 bundle 均直接失败。

debug 构建用于验证日常开发变体；release 构建用于验证不依赖 Metro 的完整 JS bundle。CI 中的 release 构建使用 debug keystore 签名，仅作为 CI 验证产物，不是生产签名发布。正式分发请使用上文 `npm run release:android`。

`platform 37` 在 Google 仓库里的包名为 `platforms;android-37.0`，检查逻辑同时接受 `android-37.0` 与 `android-37` 两种目录名。

Linux 上可直接用 CI 同一套脚本准备工具链：

```bash
bash ci/install-android-toolchain.sh && . .android-toolchain-env.sh
```

工具链归档与预装目录基线锁定在 `ci/android-toolchain.lock`（支持 `|` 分隔多源回退，逐个校验 SHA-256）。维护版本时使用 [`ci/refresh-toolchain-lock.sh`](ci/refresh-toolchain-lock.sh) 重算摘要与整树基线，步骤见 [`docs/runbooks/Android工具链维护.md`](docs/runbooks/Android工具链维护.md)。

### GitHub Actions 运行规则

[查看 CI 运行记录](https://github.com/The-Unnamed-Dev/campus-ledger/actions/workflows/ci.yml)。面向 `main` 的 PR 和 `main` 上的推送自动运行后端、管理端和 Android 检查。更新 PR 时取消该 PR 的旧运行。普通功能分支推送不重复触发。作业使用 GitHub 托管的 Ubuntu 24.04，构建和测试使用 Node 22.23.4 容器。

| 触发方式 | 数据库验证 |
|---|---|
| PR | 仅改动 `docs/`、Markdown、`app/` 或 `admin/` 时跳过。其余改动（含 CI、脚本与共享配置）运行轻量检查 |
| `main` 推送 | 除纯文档（`docs/`、`*.md`）外运行全量检查 |
| 每周日 03:17 UTC（北京时间 11:17） | 在默认分支上跑全量检查 |
| 手动或 API 触发 | `mode=light`（默认）或 `mode=full`，另可选 `toolchain-cold` 单独验证归档源 |

工作流合入默认分支后，可在 **Actions → CI → Run workflow** 选择分支和模式，也可以在仓库根目录执行以下命令。发布候选须核对实际运行的提交 SHA。

```bash
gh pr checks <PR编号> --watch
gh workflow run ci.yml --ref main -f mode=full
gh workflow run ci.yml --ref main -f mode=toolchain-cold
gh run view <运行ID> --verbose
gh run download <运行ID> -n android-release
```

- **合并前核对**。在 PR 的 Checks 中确认最新提交的 `CI required` 成功。该检查汇总三端、`db:scope` 和适用的 DB 作业，只有范围判定为 `skip` 才接受跳过 DB。Owner 可在分支保护中将它设为必需检查。冷启动独立运行，不参与 PR 判定。
- **MySQL**。每次最多启动一个 DB 作业。轻量限时 90 分钟，全量限时 120 分钟。`db:scope` 从 [版本锁](server/scripts/db/mysql-image.json)读取并校验带摘要的镜像引用。GitHub Actions 在作业网络内以 `mysql` 启动独占服务容器，测试通过 `MIGRATION_MYSQL_URL` 借用实例，并使用独立连接验证资源清理。详见[数据库迁移手册](docs/runbooks/数据库迁移.md)。
- **构建与产物**。后端和管理端各限时 20 分钟，Android 限时 90 分钟。运行页面的 Artifacts 保留管理端 `admin-dist`、验证 APK `android-release` 与诊断 `android-reports` 七天。工作流不注入生产密钥，不发布应用。
- **Android**。默认从 Node 镜像准备工具链，也可将仓库 Actions 变量 `ANDROID_BUILDER_IMAGE` 设为按 [Dockerfile](ci/android-builder.Dockerfile) 构建的 `image@sha256:…`。预装内容须通过整树校验。手动冷启动限时 60 分钟，绕过缓存和预装镜像。详见[Android 工具链维护](docs/runbooks/Android工具链维护.md)。

### 磁盘空间与 Runner 说明

`app:verify` 在 job 内准备 JDK/SDK/Gradle 并执行构建，对磁盘余量敏感。历史 Linux 容器冷缓存全跑实测：工具链解包目录约 3,158 MB、原始归档（含 Gradle ZIP）约 1,402 MB，完整 job 峰值约 **11.4 GB**，建议预留 **14 GB** 级余量。

安装脚本在空间低于 `ANDROID_MIN_FREE_MB`（默认 `5120` MB）时提前失败，`scripts/android-build.mjs` 在低于 `2048` MB 时失败、低于 `6144` MB 时告警，并将容量/inode 现场写入 `.disk-report.txt` 作为 artifact 保留一周。在 Actions 的作业日志中查看 runner 信息和构建前的磁盘余量。

## 部署与运维资产

| 目录 | 内容概览 | 对应权威手册 |
|---|---|---|
| `deploy/ecs-test/` | 测试环境 systemd unit、Nginx/ACME、nftables 防火墙、短信中继与校验脚本 | [`华为云测试部署与真机演示.md`](docs/runbooks/华为云测试部署与真机演示.md)、[`华为云ECS接入阿里云短信认证.md`](docs/runbooks/华为云ECS接入阿里云短信认证.md) |
| `deploy/ecs-prod/` | 生产环境 systemd unit、Nginx、nftables、MySQL 与配置模板 | [`华为云生产环境准备.md`](docs/runbooks/华为云生产环境准备.md)、[`生产功能开关清单.md`](docs/runbooks/生产功能开关清单.md) |
| `deploy/db-backup/` | 定时加密备份脚本、恢复脚本与受限 backup worker | [`生产备份与迁移恢复.md`](docs/runbooks/生产备份与迁移恢复.md)、[`受控备份与账户导出验证.md`](docs/runbooks/受控备份与账户导出验证.md) |

## 协作流程

need → issue → 分支 → PR → 按改动范围满足合并条件 → Owner 合并。分支保护、评审边界、标签体系、issue/PR 模板与 `gh` 命令基线见根 [`AGENTS.md`](AGENTS.md)、[`docs/issue与epic管理.md`](docs/issue与epic管理.md) 与 [`docs/代码评审与测试.md`](docs/代码评审与测试.md)。

## 许可证与版权

本项目采用 [`PolyForm Noncommercial 1.0.0`](LICENSE) 许可证，仅供非商业用途使用，完整条款详见 [`LICENSE`](LICENSE)。

版权归属：`Copyright (c) 2026 The-Unnamed-Dev (不想取名)`。商业授权请联系 `rkimi8613@gmail.com`（详见 [`NOTICE`](NOTICE)）。
