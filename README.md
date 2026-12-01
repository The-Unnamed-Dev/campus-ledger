# campus-ledger

校园记账App（Campus Ledger）**唯一代码仓库**（monorepo）：承载全部可构建产物——Android 客户端、服务端与部署资产。

产品文档（需求、用户故事、PRD 原型、会议纪要）在文档仓库 `Campus-Ledger-Project-Doc`；本仓库 `docs/` 内的规范、决策记录（ADR）与阶段契约（Spec）为唯一权威。

## 治理入口

**开始任何工作前，先读根目录 `AGENTS.md`**（治理总纲与开发协作规范：权威顺序、角色权限、贡献流程、preflight、高风险面）。子目录另有局部纪律，只增加约束、不降低总纲：

- `app/AGENTS.md` — 前端局部纪律
- `server/AGENTS.md` — 后端局部纪律

## 目录结构

```
campus-ledger/
├── app/                       ← Android 客户端（一期唯一的客户端形态）
│   └── AGENTS.md              ← 前端局部纪律
├── admin/                     ← 管理端 SPA（React + Vite + Ant Design，ADR-03）
│   └── AGENTS.md              ← 管理端局部纪律
├── server/                    ← 服务端
│   └── AGENTS.md              ← 后端局部纪律
├── deploy/                    ← 部署资产：华为云部署脚本、容器编排文件、环境配置模板
├── docs/
│   ├── adr/                   ← 决策记录（README.md 为 ADR 元规则，INDEX.md 为索引）
│   ├── api/                   ← 后端接口交接说明（README.md 为交接入口）
│   ├── specs/                 ← 阶段契约（README.md 为 Spec 元规则，INDEX.md 为索引）
│   ├── runbooks/              ← 操作手册
│   ├── issue与epic管理.md     ← Issue/Epic 分级、标签体系、模板
│   ├── 代码评审与测试.md       ← 测试要求、作者 AI 只读对抗审查、评审清单、对抗性审查
│   └── 发布与环境.md           ← 环境隔离、发布门禁、凭据与备份
├── AGENTS.md                  ← 治理总纲与开发协作规范
└── README.md
```

> 目录结构以 `docs/adr/ADR_01_仓库结构.md` 为准；`admin/` 由 `docs/adr/ADR_03_管理后台形态.md` 新增（部分取代 ADR_01 §2.2、§2.5）。
> 构建脚本入口（preflight 等统一入口）见下文「本地 preflight 与 CI」，要求见根 `AGENTS.md` 第 6 节。

## app 客户端（issue #16 骨架）

### 环境要求

- Node **22.23.4**（根目录 `.nvmrc`；app engines 精确锁定同一版本）、Temurin JDK 17、Android SDK。
- **建议使用全英文项目路径**，例如 `D:\software-engineering\campus-ledger`；所有父目录也应只包含 ASCII 字符。Windows 下英文路径的构建、运行更顺利，可避开已复现的中文路径问题；已有中文路径的处理见下文。
- npm 源须为官方 registry：所有 npm 命令加 `--registry=https://registry.npmjs.org`（npmmirror 缺 RN 0.88 系列包）

## admin 管理端

本地先启动服务端，再运行 `npm --prefix admin ci` 和 `npm --prefix admin run dev`，打开 `http://127.0.0.1:5173/`。开发代理默认连接本机 8080 端口，可用 `ADMIN_DEV_API` 指定本机 API 地址。

首次在测试或生产环境启用管理端时，将 `admin/dist/` 静态托管在同源的 `/admin-console/`，再设置 `ADMIN_CONSOLE_URL=/admin-console/`。将 `/admin` 和 `/admin/announcements` 继续转发给 API。静态页面响应应设置 `Content-Security-Policy: frame-ancestors 'none'`，延续管理页的防嵌入保护。切换时检查从 `/admin` 的跳转、相对资源路径和登录。入口约定见 [ADR-03 §2.2](docs/adr/ADR_03_管理后台形态.md)。

## server 服务端（issue #15 骨架）

### 环境要求

- Node **22.23.4**（见 `server/.nvmrc`）；`server/package.json` 的 `engines` 为 `>=22.23.4 <23`。与客户端同属 22.x 线，CI 只需一个 Node 镜像。
  下限不能更低：直接依赖 `@nestjs/schematics@12.0.12`（及其传递依赖 `@angular-devkit/*@22.2.3`）声明 `node: ^22.22.3 || ^24.15.0 || >=26`，
  低于该范围时 `npm ci --engine-strict` 会以 `EBADENGINE` 失败。CI 镜像按此固定为 `node:22.23.4`（随 #17 落地）。
- npm 源同 app：命令加 `--registry=https://registry.npmjs.org`。
- 服务端走 ESM：NestJS 12 与 Prisma 7 的包都是 `"type": "module"`，不要改回 CommonJS。

### 首次准备

```cmd
cd server
copy .env.example .env
:: 编辑 .env，填 NODE_ENV / PORT / DATABASE_URL
npm.cmd ci --registry=https://registry.npmjs.org
```

### 常用命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 监听源码改动并自动重启 |
| `npm run build` | 先 `prisma generate`，再 `tsc --noEmit` 全量类型检查，最后编译到 `dist/` |
| `npm run typecheck` | 单独跑类型检查（含 `test/` 与 `prisma.config.ts`，覆盖 `nest build` 编不到的文件） |
| `npm start` | 运行编译产物（需先 build） |
| `npm run lint` | ESLint 检查 |
| `npm test` | Jest（ESM 模式，`--experimental-vm-modules` 已写进脚本） |
| `npm run test:cov` | 同上并输出覆盖率；低于 `jest.config.cjs` 的 80% 基线时失败 |
| `npm run verify:statement-timeouts` | 需要 `MYSQL_URL` 指向一个可丢弃的实例；用 TCP 代理扣留响应，验证已建连后的等待有上限且连接池可恢复（见 runbook §2.1） |
| `npm run db:generate` | 生成 Prisma Client 到 `src/generated/prisma`（不入库，build/test 会自动重建） |
| `npm run db:validate` | 校验 `prisma/schema.prisma` |
| `npm run db:migrate:dev` | local 两阶段迁移；先 `-- --create-only --name describe_change`，审阅 SQL 后再应用，带审阅指纹和模型一致性核验 |
| `npm run db:migrate:deploy` | 显式任务应用已有迁移，有限超时、脱敏、原样传递失败退出码 |
| `npm run db:migrate:review` | 手工审阅后记录模型、配置、lockfile 与全部迁移的指纹；不是 Owner 批准 |
| `npm run db:migrate:status` | 核查版本化迁移历史，失败不触发自动修复 |
| `npm run db:local` | 前台启动本任务独占、可丢弃的 MySQL 8.4.11，运行时/迁移账号分离 |
| `npm run test:migration` | 创建全新 MySQL，执行真实迁移、部分失败、恢复等集成检查，供 #17 调用 |

**禁止使用 `prisma db push`**：结构变更只能走版本化迁移，见 `docs/specs/spec_01_数据库迁移与恢复.md`。

`db:generate` 与 `db:validate` 只处理 schema，无需 `DATABASE_URL`。迁移命令必须显式提供 `MIGRATION_DATABASE_URL`，不回退到运行时的 `DATABASE_URL`，local dev 还需独立影子库 `SHADOW_DATABASE_URL`。命令使用本地锁定的 Prisma CLI；连接与总预算、审阅顺序、一次性库准备和失败恢复步骤见 [数据库迁移 Runbook](docs/runbooks/数据库迁移.md)。

MySQL 基线在 `server/scripts/db/mysql-image.json` 固定版本与摘要。实例来源按优先级三选一：`MIGRATION_MYSQL_URL` 指向的外部实例（CI 的 GitLab services 走这条，只借用实例、不接管生命周期，结束时删除自建临时库）、`MIGRATION_MYSQLD` 指向的原生 `mysqld`（由工具创建临时数据目录）、以及默认的 Docker 一次性容器。集成测试不会读取应用数据库 URL，也不会连接既有 local/test/prod 库；外部实例 URL 禁止携带库名与查询参数，版本不符（非 8.4.11）直接失败。数据库服务未准备好、任何断言或清理失败，命令均失败，不静默跳过。

### 接口约定

本人学校/年级和头像接口、持久化目录准备、权限及恢复步骤见[个人资料与头像手册](docs/runbooks/个人资料与头像.md)。接口复用已有会话鉴权；头像目录未就绪时拒绝图片操作，不影响登录和学校/年级读写。

- 成功：`{ "data": ... }`；204 无响应体，不做包装。
- 错误：`{ "error": { "code": "...", "message": "...", "details"?: ... } }`。
- 错误码：`VALIDATION_ERROR`（输入校验失败，由全局校验管道产出）、`NOT_FOUND`（404）、`INTERNAL_ERROR`（500）、`NOT_READY`（就绪探针失败，503）、`SERVICE_UNAVAILABLE`（其余 503），其余 4xx 一律 `HTTP_ERROR` 并保留业务抛出的原始文案（包含业务主动抛出的 400，避免真实原因被「校验失败」吞掉）。
  503 分两类：只有 `NotReadyException`（就绪探针）报 `NOT_READY` 并只记一行日志；其他来源的 503 报 `SERVICE_UNAVAILABLE`，正常记录脱敏后的诊断链。
- 请求体校验是运行时行为：未在 DTO 声明的字段会被**拒绝**而不是静默丢弃；500 响应只回笼统文案，堆栈只进日志。

### 健康检查

| 端点 | 语义 | 数据库不可用时 |
|---|---|---|
| `GET /healthz` | 进程存活 | 仍然返回 200 |
| `GET /readyz` | 可接收业务流量（含数据库连通性） | 返回 503，`code` 为 `NOT_READY` |

配置在启动阶段校验：`NODE_ENV`、`DATABASE_URL` 缺失，`PORT` 越界等会让进程**直接失败并以非零码退出**，错误信息只报字段与规则，不回显连接串内容。`NODE_ENV` 没有默认值，环境标识必须显式声明。

### 数据库超时与连接池

| 变量 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `DB_READY_TIMEOUT_MS` | 2000 | 100–30000 | `/readyz` 的探测预算，超出即 503 |
| `DB_CONNECT_TIMEOUT_MS` | 1000 | 100–30000 | 建立单条连接的上限 |
| `DB_POOL_ACQUIRE_TIMEOUT_MS` | 1500 | 100–60000 | 连接池占满或建连失败时的等待上限 |
| `DB_POOL_SIZE` | 10 | 1–50 | 连接池大小 |
| `DB_SOCKET_TIMEOUT_MS` | 30000 | 1000–120000 | 已建连后 socket 无数据可读的最长等待；服务端收了语句不回包时，到期即断开该连接 |

零值、负数、`Infinity` 与非整数会被启动校验拒绝（它们等价于无限等待或立即超时）。
驱动器在池内建连失败后会重试到 `acquire` 到期，实测失败耗时大致由它主导（`connect` 不决定总等待）。因此 `/readyz` 不依赖驱动按时报错：预算内必定有界返回，超时后会把底层真实原因补记到日志（先一条 `READY_TIMEOUT`，随后一条带真实错误码）。实测数据与排查对照见 `docs/runbooks/数据库超时与就绪.md`。
**没有 `DB_QUERY_TIMEOUT_MS`**：驱动把 `queryTimeout` 实现为 `SET max_statement_time`，只有 MariaDB ≥ 10.1.2 支持；在 MySQL 上设置它会让**每一次建连**都以 `ER_TIMEOUT_NOT_SUPPORTED` 失败。本项目跑 MySQL，所以语句级兜底只能靠 `socketTimeout`。

调参依据、现象对照与实测数据见 `docs/runbooks/数据库超时与就绪.md`。

日志侧：连接串、账号、密码、邮箱在写日志前统一擦除（`src/common/logging/redact.ts`），堆栈保留以便定位未处理异常。

## 注册服务（issue #33）

账号安全规则见 [Spec 02](docs/specs/spec_02_账号认证与资料边界.md)，配置、测试驱动与失败恢复步骤见[注册验证与恢复手册](docs/runbooks/注册验证与恢复.md)。注册路由已接入统一 DTO、响应和错误出口，账号基础模型与版本化迁移位于 `server/prisma/`；登录、找回、改密和客户端页面仍按对应 issue 交付。

测试投递由 local/test 同进程驱动接收，默认禁用且 prod 拒绝测试模式；公开 API 与日志不提供取码。`preflight:db` 除原有迁移/恢复检查外，还执行真实 MySQL 的注册、并发、限流、投递/事务中断与数据保留验证。

## 本地 preflight 与 CI

推送前跑仓库根的统一入口，它与 CI 调用同一组命令（`npm --prefix ...` 转发到各子项目已有脚本，不复制检查逻辑）：

| 命令 | 做什么 | 对应 CI job |
|---|---|---|
| `npm run preflight:server` | server：`lint` + 全部单元测试（含迁移命令单测）+ `build`（内含 `tsc --noEmit`） | `server:verify` |
| `npm run preflight:admin` | admin：`lint` + Vitest 单元/组件测试 + `build`（`tsc --noEmit` + `vite build`）+ 产物校验（入口、资源引用、生产构建、无 sourcemap、无浏览器存储） | `admin:verify` |
| `npm run preflight:app` | 工具链回归测试 + app `lint` + Jest + `tsc --noEmit` + `test:config-build` + `test:api-http` + Android debug/release build（release 带 JS bundle） | `app:verify` |
| `npm run preflight:db:light` | 在隔离 MySQL 上验证完整迁移链、模型一致性、重复部署、代表性部分 DDL 失败恢复和外部实例清理 | `db:migration-verify` |
| `npm run preflight:db:groups -- <组名> [更多组名]` | 在隔离 MySQL 上执行指定组 | 作者按影响面本地执行 |
| `npm run preflight:db` | 全量迁移、业务回归和外部实例清理。需要旧版服务构建的兼容演练按业务 runbook 补齐 | `db:migration-full`（按需） |
| `npm run preflight` | 后端、管理端、客户端和全量 DB 检查 | 本地完整验证 |

按 [AGENTS.md §6](AGENTS.md#6-推送前自检preflight) 选择范围。后端代码执行 `preflight:server`，管理端代码执行 `preflight:admin`，Android 客户端代码执行 `preflight:app`，共享构建、依赖或 CI 变更执行全部适用项。DB 影响按以下组别覆盖，发布候选使用全量入口：

| 组名 | 检查范围 |
|---|---|
| `migration` | 基础迁移、完整迁移链和模型一致性、重复部署、代表性恢复 |
| `accounts` | 注册、会话、密码、个人资料与相关迁移恢复 |
| `ledger` | 分类、账目录入和编辑删除、账单查询、周期统计与相关迁移恢复 |
| `budget` | 预算迁移、设置和进度、快照一致性和连接池故障 |
| `import` | 导入预览、确认和相关迁移恢复 |
| `reminders` | 提醒偏好、批量确认、跨日关闭、账号隔离和相关迁移恢复 |
| `ai` | 小禾授权、前台会话、逐笔明细脱敏、多实例撤权和迁移恢复 |
| `backup` | 受控备份、细粒度权限、账户导出、过期清理与隔离恢复 |
| `lifecycle` | 外部实例资源清理 |

例如，预算 SQL 变化执行 `npm run preflight:db:groups -- budget`。同时影响预算和导入可传 `budget import`。预算 schema 变化传 `migration budget`，并按 [预算 runbook](docs/runbooks/周月预算验证与恢复.md) 提供旧服务兼容证据。空选和未知组返回非零退出码。业务组选跑会自行生成 Prisma Client 和编译服务。

### 前置

| 命令 | 需要什么 |
|---|---|
| `preflight:server` | Node 22.23.4（根 `.nvmrc`）、`server` 依赖已按 lockfile 安装 |
| `preflight:admin` | 同上；`admin` 依赖已按 lockfile 安装。纯 Web 工程，不需要 JDK/Android SDK |
| `preflight:app` | 同上；工具链回归测试使用 Bash（也可在 Linux 容器中运行）；另需 `JAVA_HOME` 指向 JDK 17、`ANDROID_HOME`（或 `ANDROID_SDK_ROOT`）指向含 platform 35、platform 37（目录名 `platforms/android-37.0`）、build-tools 37.0.0 与 36.0.0、NDK 27.1.12297006、CMake 3.22.1 及已接受许可文件的 SDK；Linux CI 按 `ci/android-toolchain.lock` 校验工具链归档或预装目录 |
| DB preflight | 三选一：Docker 引擎（自动起一次性 MySQL 8.4.11，tag 与摘要锁定在 `server/scripts/db/mysql-image.json`）；`MIGRATION_MYSQL_URL` 指向一台独占的同版本 MySQL（CI 用 GitLab services）；`MIGRATION_MYSQLD` 指向原生 mysqld（见 [数据库迁移手册](docs/runbooks/数据库迁移.md)）。本地运行生命周期组还需 Docker 或独占外部实例 |

Android 那步走 `scripts/android-build.mjs`：先检查 `JAVA_HOME`、`ANDROID_HOME`、六个必要组件的关键文件和已接受许可，缺什么直接列出；Linux CI 在调用构建入口之前按锁文件校验工具链归档或预装目录。随后调用 `gradlew assembleDebug assembleRelease --no-daemon`（Windows 用 `gradlew.bat`，正确引用含空格的路径和参数），最后用 JDK 自带的 `jar tf` 检查 release APK 内确有 `assets/index.android.bundle`。`app/android/gradle.properties` 禁止 AGP 隐式补装 SDK，工具链不全、或 release 产物没带 bundle，都会**失败**，不会静默跳过。

`npm run test:tooling` 可单独验证冷安装、缓存命中和损坏恢复、外部工具链完整性、Gradle 校验、路径参数以及 Windows 和 Linux 的构建前置检查。测试使用本地夹具。

Linux 上不想手工装 SDK 时，可以直接用 CI 同一套脚本准备：

```bash
bash ci/install-android-toolchain.sh && . .android-toolchain-env.sh
```

锁文件指定 Linux x86-64 的 JDK 和七个 SDK 包的原始归档、固定修订版与 SHA-256。安装脚本先校验归档，再解包到新的工作区目录，自动替换残缺安装。Android SDK 许可沿用此前 CI 接受的版本。Gradle 发行包取自 wrapper 配置，按其中的 SHA-256 校验并放入 wrapper 正常查找的目录。任何必需归档校验或解包失败都会以非零退出。

debug 构建用于验证日常开发变体；React Native 默认不为 debug 打 JS bundle，所以另构建 release 来验证「产物不依赖 Metro」。本工程 release 使用 debug keystore 签名，仅作为 CI 验证产物，不是生产签名发布。两项构建都必须成功。CI 归档带 JS bundle 的 release APK，不归档 debug APK，以控制归档大小。

正式签名的分发包不能走上面的入口：版本号在 `app/version.json`，签名从环境变量读取，缺少密钥或 HTTPS 地址时 Gradle 直接失败。构建、验签与交付物生成统一用 `npm run release:android`，步骤与交付清单见 [Android 正式签名与 APK 交付](docs/runbooks/Android正式签名与APK交付.md)。CI 不持有生产密钥，仍需保持现有 debug 签名的 release 构建。

platform 37 的包名要注意：Google 仓库里只有 `platforms;android-37.0`，没有裸的 `platforms;android-37`。目录名对不上时 AGP 会报 `Failed to find Platform SDK with path: platforms;android-37`，所以检查逻辑接受 `android-37.0` 与 `android-37` 两种目录。

### CI 侧的平台前置

纯前端或纯文档 MR 没有共享构建或 DB 影响时不启动 MySQL。服务端、DB 测试、共享构建或 CI 配置变更的 MR，以及普通 `main` 流水线，运行轻量 DB job。在 GitLab 的 **Run pipeline** 页面选择 `main` 并设置 `DB_PREFLIGHT_FULL=1`，可以运行全量 DB job。适用的迁移、环境或清理检查失败时，作业与流水线均失败。

Android 工具链默认使用纯 Node 镜像。工具链缓存只包含 `.android-toolchain-cache/` 下的原始 ZIP 和 tar.gz，JDK/SDK 解压目录、生成的环境脚本和 Gradle wrapper 解压目录留在作业工作区。Gradle 发行 ZIP 与 JDK/SDK 归档使用同一组缓存，键只由 `ci/android-toolchain.lock` 的内容构成：锁不变时所有分支和所有 MR 共用同一份归档，第一个跑通的分支把缓存种下，其余直接命中。键里不再包含分支名、MR 编号或 wrapper 配置——带上它们会让每个 MR 各自冷启动一次，等于每次评审都重新下载 1.4GB；Gradle 版本变化只需补下那一个 ZIP。平台仍按 protected / non_protected 分成两个缓存桶，`main` 与 MR 互不可见。每次使用前都按预期摘要校验，缓存缺失或损坏时重新下载对应归档；失败时保留错误诊断。完整命中时只校验、解包，无须再次下载工具链。

项目未启用 Container Registry。将来若有可用镜像，可把 `ANDROID_BUILDER_IMAGE` 设为 `image@sha256:...`，镜像由 `ci/android-builder.Dockerfile` 使用同一安装脚本构建。Runner 运维也可将同样方式生成的 JDK 和 SDK 按只读目录挂载，并设置 `JAVA_HOME` 与 `ANDROID_HOME`。安装脚本在运行其中任何程序前对两棵目录的名称、内容、权限与符号链接做整树校验。匹配时只准备 Gradle 发行包，校验不匹配时回到工作区安装。

维护工具链版本时不要手改摘要：[`ci/refresh-toolchain-lock.sh`](ci/refresh-toolchain-lock.sh) 会取镜像上最新的 JDK 17 构建、算 SHA-256、改写锁文件并重算整树基线，一条命令完成；锁的归档行支持用 `|` 分隔多个源，按序回退且逐个校验摘要。国内镜像只保留发行线的最新构建，上游一发新版旧包就会消失，所以这一步是常规运维而不是应急，步骤见 [Android 工具链维护手册](docs/runbooks/Android工具链维护.md)。锁文件变更会切换 CI 缓存键；需要对同一提交验证冷跑时手动触发 `app:toolchain-cold`，它不读缓存、不阻塞合并。作业超时保持 90 分钟。

两个 DB job 共用同一 MySQL 服务配置。`.gitlab-ci.yml` 的 `MYSQL_SERVICE_IMAGE` 默认值与 `server/scripts/db/mysql-image.json` 是同一个 `image@sha256` 引用，job 的 `before_script` 会比对两者。换成内网 registry 时必须保留同一摘要。

DB job 的 MySQL 由 GitLab services 提供（别名 `mysql`），Runner 负责把它接入同一网络。若 Runner 访问不了 Docker Hub，把 CI/CD Variable `MYSQL_SERVICE_IMAGE` 改成保留同一摘要的内网镜像引用（如 `registry.example.com/library/mysql:8.4.11@sha256:<锁定摘要>`）。

该 job 的 `before_script` 先分辨失败层级：变量未展开、service 别名解析不到，都会直接报出原因，不会退化成迁移测试里的 `Access denied` 或 `ECONNREFUSED`。也不要在 job 内用 `docker run -p 127.0.0.1` 起实例——端口绑在宿主机回环上，job 容器从 `127.0.0.1` 连不到（已实测）。

外部实例的资源回收由 `server/test/migration/external-lifecycle.test.mjs` 守护，用**独立连接**核对结果（不复用被测实例自己的连接）：自建库、迁移账号、运行时账号在 `dispose` 后必须消失；同前缀但不属于本任务的库与无关账号必须原样保留；建库成功但授权失败、账号删除失败、控制连接被中断这三种异常路径都必须让清理明确失败，而不是报成功。CI 复用 services 实例，本地没有 `MIGRATION_MYSQL_URL` 时自己起一台带归属标签的独占 Docker 实例。

这套断言是补上上一轮的缺口：把 `createdUsers` 的删除循环临时停用后，原有的迁移套件仍然全绿，而本套件会直接报「账号未回收」。

缓存覆盖 npm 下载缓存、Gradle 缓存与经校验的工具链，从不缓存 `node_modules`：缓存未命中只会变慢，安装与检查每次都真实执行。工具链缓存会带来额外归档开销，因此验收必须在同一提交、同一 Runner 对照冷/热作业的工具链准备、缓存恢复/归档及总耗时，不能只统计省掉的下载步骤。

### 磁盘空间与 Runner 选择

`app:verify` 要在 job 内装 JDK + SDK + Gradle 发行包再构建，对磁盘余量敏感。main 流水线 #143002 就是在这里报 `No space left on device`（`build-tools/36.0.0` 下载阶段）。

安装脚本在安装前、完成或失败时打印同一组指标，失败时再补一份现场：工作区、工具链目录、`GRADLE_USER_HOME`、`TMPDIR` 所在文件系统的**可用容量与 inode**，以及解压目录和原始归档占用。这些同时写入 `.disk-report.txt`，作为 artifact 保留一周，便于事后复核而不是只看到一句 ENOSPC。

占用参考（历史构建实测采用 Linux 容器、冷缓存、`assembleDebug + assembleRelease` 全跑）：

| 阶段 | 占用 |
|---|---|
| 新版工具链占用 | 约 3,158 MB 解包目录，另有约 1,402 MB 原始归档（含 Gradle ZIP） |
| 历史完整 job 峰值 | **约 11.4 GB** |
| 历史工作区占用 | 11.1 GB：`.gradle-home` 4347、`.android-toolchain` 3016、`app/android/app/build` 2621、`node_modules` 559、`.cxx` 528 |

也就是说，跑完一个 `app:verify` 建议准备 **14 GB** 级余量；空间不足时**在开始下载前就失败**。`ANDROID_MIN_FREE_MB`（默认 5120，对应归档和解包阶段）低于阈值会直接报出还差多少、是哪个文件系统，避免装到一半留下半成品 SDK。构建阶段另有兜底：`scripts/android-build.mjs` 在低于 2048MB 时失败、低于 6144MB 时告警，并在构建前后打印各目录可用容量。

`app:verify` 通过 `tags: [unicom-docker]` 定向到历史上构建成功过的 Runner。**这只是调度假设，不是修复**：两个 Runner 注册项的 system ID 相同，可能共用宿主机存储，换过去未必避开瓶颈。job 开头会打印 `CI_RUNNER_ID` / `CI_RUNNER_DESCRIPTION` / `CI_RUNNER_TAGS` 与 `uname -n`，确保"这次到底是谁跑的"有据可查；真正的判据仍是空间诊断里的数字和修复后的 main 流水线结果。

### 失败实验（验收用）

在独立探针分支上逐项临时破坏，确认流水线变红后回滚，破坏不进入最终 diff：

```bash
# 1. lint：在 server/src 里留一个未使用变量
# 2. 单测：把某个 expect 改成必然失败
# 3. Android build：把 app/android/app/build.gradle 里的 compileSdk 改成不存在的值
# 4. 迁移：让一个迁移 SQL 语句失败
```

每一项都应让对应 job 与整条流水线失败（非零退出码），且日志能定位到具体步骤。

## 技术栈与选型说明

本项目采用以 TypeScript 为主要业务语言的前后端分离架构。一期客户端为 Android App，使用 React Native 开发；客户端通过 HTTPS API 访问服务端，不直接连接 MySQL。

| 层次 | 技术选择 | 职责与当前状态 |
|---|---|---|
| Android 客户端 | React Native + React + TypeScript | 构建手机界面、管理页面状态和调用 API；客户端骨架已落地 |
| 客户端工程方式 | React Native CLI（bare workflow） | 管理 Android 原生工程与构建流程，不使用 Expo |
| 服务端 | Node.js + NestJS + TypeScript | 处理身份认证、参数校验、记账与预算等业务规则；骨架已落地（NestJS 12，ESM），业务接口尚未实现 |
| 数据访问 | Prisma ORM | 在服务端访问数据库，管理数据模型、生成查询客户端及执行数据库结构迁移；已装配 Prisma 7 + MySQL driver adapter，尚无业务模型 |
| 数据库 | MySQL | 持久化保存用户、账目、分类与预算数据 |

### 技术边界

- 使用同一种语言不代表前后端自动共享类型；API 输入、响应及运行时校验仍须明确约定。
- Prisma 仅在服务端使用，不替代业务校验、权限检查、数据库约束和事务设计。
- 一期仅交付 Android；React Native 的跨平台能力不代表已承诺或完成 iOS 支持。
- Android 构建仍依赖 JDK、Gradle、Android SDK 等工具。下文版本矩阵中的 Kotlin 属于原生工程配套，不代表客户端业务改用 Kotlin + Jetpack Compose。


### 版本矩阵（依赖为裸精确版本，以 package-lock.json 为准）

| 组件 | 锁定版本 / 配置 | 对应关系 |
|---|---|---|
| RN / React | 0.88.1 / 19.3.0 | RN CLI bare workflow，不使用 Expo |
| Node / JDK | Node 22.23.4 / JDK 17 | 根 .nvmrc、app engines 与 server/.nvmrc 对齐；Gradle 使用 JDK 17 |
| Gradle / Android Gradle Plugin（AGP） | 9.4.1 / 9.2.1 | wrapper 固定 Gradle；AGP 来自锁定的 `@react-native/gradle-plugin/gradle/libs.versions.toml` |
| Kotlin | 2.2.0 | 与 RN Gradle plugin 版本目录一致 |
| Android SDK | compile 37 / target 36 / min 24 | 依赖模块另需 Platform 35 与 build-tools 36.0.0；主工程还需 Platform 37.0、build-tools 37.0.0、NDK 27.1.12297006、CMake 3.22.1 |
| TypeScript / Jest / ESLint | 6.0.3 / 29.7.0 / 8.57.1 | 以 package-lock.json 为准 |
| Navigation / native-stack | 7.5.1 / 7.21.0 | screens 4.30.0；safe-area-context 5.11.0 |

安装 Android Studio 的 SDK Manager（含 Android SDK Command-line Tools），然后在 PowerShell 中配置**当前终端**。路径按实际安装位置调整，避免 PATH 中旧版 Java 抢先：

```powershell
$env:JAVA_HOME = 'C:\Program Files\Eclipse Adoptium\jdk-17.0.20.101-hotspot'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:Path"
java -version
sdkmanager.bat --licenses
sdkmanager.bat 'platform-tools' 'platforms;android-35' 'platforms;android-37.0' 'build-tools;37.0.0' 'build-tools;36.0.0' 'ndk;27.1.12297006' 'cmake;3.22.1'
```

如使用 `ANDROID_SDK_ROOT`，须与 `ANDROID_HOME` 一致。也可在 `app/android/local.properties` 写 `sdk.dir=C:/Users/<用户名>/AppData/Local/Android/Sdk`；该文件不入库。模拟器需另外通过 Android Studio Device Manager 安装 API 36 / x86_64 镜像并启动，或连接已启用 USB 调试的 Android ≥ 24 真机；`adb devices` 应显示 `device`。

### 首次构建

```cmd
cd app
copy .env.example .env
npm.cmd ci --registry=https://registry.npmjs.org
npm.cmd run lint
npm.cmd test -- --runInBand
npx.cmd tsc --noEmit
npm.cmd run test:config-build
npm.cmd run test:api-http
cd android
.\gradlew.bat assembleDebug --no-daemon
```

产物：`app/android/app/build/outputs/apk/debug/app-debug.apk`。

上述是 PowerShell 命令（`.cmd` 避免 npm.ps1 的执行策略限制）；cmd 中将 `.\gradlew.bat` 写为 `gradlew.bat`。Linux/macOS 使用 `npm`、`npx` 和 `./gradlew`。前端 preflight 对应上述 lint、单元测试、类型检查、配置打包集成测试、真实 HTTP 验证和 Android build，根入口 `npm run preflight:app` 一次执行完这些步骤（见「本地 preflight 与 CI」）。涉及共享工具链或依赖清单时，还须执行上文 server 检查。

字体缩放重建与状态栏的设备回归步骤见 [app 骨架原生回归](docs/runbooks/app骨架原生回归.md)。Jest 的 screens mock 不能替代此项验证。

### 日常开发

```cmd
cd app
npm start          :: Metro，改 JS/TS 秒级热更新，无需重新 gradle
npm run android    :: 装到已连接设备/模拟器并启动
```

### API 地址注入与生产约束

- 构建期注入：Metro 启动读取 `app/.env`，已有进程环境变量优先；Babel `transform-define` 将 `process.env.API_BASE_URL` 固化为字面量。注入值同时参与 Metro 和 Babel 缓存键，Gradle JS 打包任务也把 `API_BASE_URL` 和 `.env` 列为输入。切换环境后重启 Metro/打包 CLI 即生效，无需手动清缓存。
- 未配置时仅开发使用 `http://10.0.2.2:8080`（Android 模拟器访问宿主机）；生产构建必须显式配置 HTTPS 地址。`src/api/config.ts` 拒绝非法主机、凭据、查询/片段及生产 HTTP，`ApiClient` 构造器覆盖地址也执行同一校验。生产判断依据打包的 `NODE_ENV`。
- `npm.cmd run test:config-build` 连续两次启动真实 CLI 生成生产 bundle，使用不同 API 地址并复用缓存，执行产物验证最终注入值。
- 客户端路径必须以单个 `/` 开头（否则 `INVALID_PATH`），防止 `@host` 等输入改写 API 主机。客户端不对请求做隐式重试。超时涵盖 token provider、fetch 和响应处理；主动取消为 `ABORTED`，超时为 `TIMEOUT`，provider throw/reject 为 `TOKEN_PROVIDER_ERROR`，均不继续发送等待中的写请求。provider 本身没有取消接口，可能继续运行，但其迟到结果不会发送请求。
- 请求头按大小写无关语义覆盖：调用方可覆盖默认 Accept；有 JSON body 时使用单个 `application/json`；provider 非空令牌覆盖调用方 Authorization。请求体无法序列化时在发送前返回 `INVALID_REQUEST_BODY`，不调用 fetch；真正网络失败仍为 `NETWORK_ERROR`，均不回显底层异常中的请求信息。
- 401 只调用预留 `onUnauthorized`，不实现登出/刷新。回调同步抛错或异步 reject 时，保留原始 HTTP 错误的 status/code/message/details，并在 `ApiError.unauthorizedCallbackError` 附带 `UNAUTHORIZED_CALLBACK_ERROR`；不暴露原始回调/provider 异常文本。非 JSON/非法结构保留 HTTP 状态，分别返回 `INVALID_RESPONSE`（成功响应）或 `UNEXPECTED_ERROR_FORMAT`（错误响应）。

### 项目路径与构建注意（Windows）

全英文真实路径已通过本项目的 APK 构建、安装和 Android 模拟器运行验证。

物理路径也应足够短：CMake 3.22.1 配套的 Windows Ninja 在原生对象文件路径超过 260 字符时会报 `Filename longer than 260 characters`，深层 `.worktrees/` 中的 release 构建可能触发。遇到此错误，请按下述方式使用 `D:\cl12` 一类短路径的干净物理工作树；不要复制旧的 CMake/autolink 缓存。含空格的路径和参数由根构建入口正确引用，但这不取消原生工具的路径长度限制。

中文真实路径和指向它的 ASCII junction 均已复现 autolink 失败：CLI 仍返回中文物理路径，Gradle 报依赖 projectDirectory 不存在。`settings.gradle` 的直接 node 调用未解决此问题。请从**新建的纯 ASCII 物理 worktree**构建。移动旧 worktree 会携带包含绝对路径的 autolink/CMake 缓存，因此这里使用干净工作树：

```powershell
# 先在原 issue 分支 worktree 提交待验证代码，再从仓库创建构建验证工作树
# detached 允许 issue 分支继续留在原 worktree；目标目录须尚不存在
git worktree add --detach D:\campus-ledger-issue16 infra/issue-16-app-skeleton
cd D:\campus-ledger-issue16\app
npm.cmd ci --registry=https://registry.npmjs.org
# 在该 worktree 按前文配置 JAVA_HOME / ANDROID_HOME / .env 后构建
cd android
.\gradlew.bat assembleDebug -PreactNativeArchitectures=x86_64 --no-daemon
```

该工作树验证的是指定分支的已提交版本，原工作区未提交的修改不会自动带入。日常开发仍在原 issue 分支 worktree；验证目录从头运行 `npm ci`，不复制旧的 `node_modules` 或原生构建缓存。

### 构建提速

仅编当前架构可大幅缩短原生编译时间：`gradlew.bat assembleDebug -PreactNativeArchitectures=x86_64`（模拟器调试场景）。首次全量构建需 15~30 分钟，日常增量 1~3 分钟。

## 协作流程

need → issue → 分支 → MR → 按改动范围满足合并条件 → Owner 合并。分支保护、评审边界、标签体系、issue/MR 模板与 glab 命令基线见根 `AGENTS.md` 与 `docs/issue与epic管理.md`。
