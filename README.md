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
├── server/                    ← 服务端
│   └── AGENTS.md              ← 后端局部纪律
├── deploy/                    ← 部署资产：华为云部署脚本、容器编排文件、环境配置模板
├── docs/
│   ├── adr/                   ← 决策记录（README.md 为 ADR 元规则，INDEX.md 为索引）
│   ├── specs/                 ← 阶段契约（README.md 为 Spec 元规则，INDEX.md 为索引）
│   ├── runbooks/              ← 操作手册
│   ├── issue与epic管理.md     ← Issue/Epic 分级、标签体系、模板
│   ├── 代码评审与测试.md       ← 测试要求、作者 AI 只读对抗审查、评审清单、对抗性审查
│   └── 发布与环境.md           ← 环境隔离、发布门禁、凭据与备份
├── AGENTS.md                  ← 治理总纲与开发协作规范
└── README.md
```

> 目录结构依据《08-仓库结构》草稿；该决策定案后固化为 `docs/adr/ADR_01_仓库结构.md`，届时以 ADR 为准。
> 构建脚本入口（preflight 等统一入口）随项目骨架与 CI 选型落位，要求见根 `AGENTS.md` 第 6 节。

## app 客户端（issue #16 骨架）

### 环境要求

- Node ≥ 22、JDK 17（Temurin）、Android SDK（compileSdk 37 / build-tools 37.0.0 / NDK 27.1.12297006 / CMake 3.22.1 由构建自动安装）
- npm 源须为官方 registry：所有 npm 命令加 `--registry=https://registry.npmjs.org`（npmmirror 缺 RN 0.88 系列包）

### 版本矩阵（依赖为裸精确版本，以 package-lock.json 为准）

React Native 0.88.1 · React 19.3.0 · TypeScript 6.0.3 · Jest 29.7.0 · ESLint 8.57.1 · Gradle 9.4.1 · Kotlin 2.2.0 · @react-navigation/native 7.5.1 · native-stack 7.21.0 · react-native-screens 4.30.0 · safe-area-context 5.11.0

### 首次构建

```cmd
cd app
copy .env.example .env
npm install --registry=https://registry.npmjs.org
npm run lint
npm test
npx tsc --noEmit
cd android
gradlew.bat assembleDebug
```

产物：`app/android/app/build/outputs/apk/debug/app-debug.apk`。

### 日常开发

```cmd
cd app
npm start          :: Metro，改 JS/TS 秒级热更新，无需重新 gradle
npm run android    :: 装到已连接设备/模拟器并启动
```

### API 地址注入与生产约束

- 构建期注入：Metro 启动读取 `app/.env`，Babel `transform-define` 将 `process.env.API_BASE_URL` 固化为字面量；未配置时默认 `http://10.0.2.2:8080`（Android 模拟器访问宿主机）
- `src/api/config.ts` 在生产环境拒绝明文 HTTP（`isProductionEnv()` 依据 `NODE_ENV`），开发环境允许明文用于联调
- 客户端不对请求做隐式重试（防重复提交），401 仅触发预留回调

### 中文路径构建注意（Windows）

项目路径含中文时，Gradle 会把 autolink 命令输出的 UTF-8 中文按 GBK 解码导致路径乱码。本仓库已将 autolink 改为直接 `node` 调用（见 `app/android/settings.gradle`），但仍需从**纯 ASCII 路径**构建：用目录联接映射后进入构建（一次性）：

```powershell
New-Item -ItemType Junction -Path D:\cl-main -Target "D:\你的中文路径\campus-ledger"
cd D:\cl-main\app\android
gradlew.bat assembleDebug
```

### 构建提速

仅编当前架构可大幅缩短原生编译时间：`gradlew.bat assembleDebug -PreactNativeArchitectures=x86_64`（模拟器调试场景）。首次全量构建需 15~30 分钟，日常增量 1~3 分钟。

## 协作流程

need → issue → 分支 → MR → Owner 评审合并。分支保护、标签体系、issue/MR 模板与 glab 命令基线见根 `AGENTS.md` 与 `docs/issue与epic管理.md`。
