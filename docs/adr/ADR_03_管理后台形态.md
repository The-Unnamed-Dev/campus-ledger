# ADR 03：管理后台形态与边界（单后端 + 独立 Admin SPA）

## 1. 背景

EPIC-11 的管理后台当前是 `server/src/announcements/admin-page.ts` 里的一个 HTML 字符串：由 server 在 `GET /admin` 直接返回，CSS 与脚本内联，脚本靠 `sha256` 哈希进 CSP 才能执行。它没有独立工程、没有构建产物、不能独立托管，页面样式与交互能力受字符串拼接约束，也无法承载 EPIC-11 后续的管理界面。

`#121` 要求把管理后台迁移为独立前端工程。本 ADR 决定迁移后的形态、与后端的边界，以及 `GET /admin` 的承载方式；具体页面与业务规则见 issue 与对应的接口交接说明，不在本 ADR 内重复。

## 2. 决策

### 2.1 管理端是代码仓库内的独立前端工程 `admin/`

**【决策｜enforced】**

管理端以顶层目录 `admin/` 存在于唯一代码仓库，作为与 `app/` 并列的第二套前端工程：

1. `admin/` 自带依赖清单、lockfile、lint/测试/构建入口，产出可独立托管的静态产物（`admin/dist/`）。
2. 技术栈：React + TypeScript，构建工具 Vite，组件方案 Ant Design（团队确认的管理端组件库），单元测试 Vitest + Testing Library。
3. `admin/` 与 `app/` 是**两套独立前端**，不共享组件代码、样式令牌与构建配置；它们共用同一后端、同一 `users` 账号表与角色字段。
4. 不拆分独立 Git 仓库：ADR-01 §3.1「一切可构建产物只能存放在唯一代码仓库」继续生效；拆分触发条件（出现第二个可独立部署的服务，或部署凭据需物理隔离）尚未满足。

强制机制：根 `package.json` 的 `preflight:admin`（lint + 单元测试 + build + 产物校验）与 [GitHub Actions 工作流](../../.github/workflows/ci.yml) 的 `admin:verify` 作业；`admin/package.json` 以裸精确版本声明直接依赖。

### 2.2 管理端与后端同源托管，`GET /admin` 只做跳转

**【决策｜enforced】**

1. 后端不再返回任何管理页 HTML，也不再维护管理页的 CSP 哈希。
2. `GET /admin` 保留为唯一入口，只做跳转：
   - 配置了 `ADMIN_CONSOLE_URL` 时返回 `302`，`Location` 为该值；
   - 未配置时返回 `404` 与 `ADMIN_CONSOLE_UNAVAILABLE`，不回显任何地址或部署信息。
3. `ADMIN_CONSOLE_URL` 的取值必须是**同源绝对路径**（以 `/` 开头、不以 `//` 开头、不含空白与控制字符），默认不配置。取值非法时服务端启动即失败，不静默降级为跳转到根路径。
4. 同源是硬约束：后端未启用 CORS，跨源托管会让浏览器的鉴权请求全部失败。管理端产物必须与 API 处于同一来源（由反向代理把静态目录挂在同源路径下），跨源部署需要单独的 CORS 决策，不在本 ADR 内。
5. 管理端令牌、待确认公告与幂等键只保留在页面内存中：刷新即丢失，需重新登录；这与被取代的内联页行为一致，不引入持久化令牌存储。

强制机制：`server/test/admin-console.spec.ts`（跳转与未配置两个分支、配置校验）、`server/test/config.spec.ts`（取值校验）、`admin/` 的单元测试。

### 2.3 管理端手动发布只面向全员

**【决策｜enforced】**

管理端的公告发布界面只保留「拟定公告 + 发布」两步：不提供可见范围选择控件，发布请求固定 `audience: 'all'`，不提交 `account` 字段。

后端既有的定向公告能力**保留**，供 #105 的资料变更流程在写入资料时自动向当事用户发出定向公告（系统写入，不经管理员人工操作）。因此本决策约束的是**管理端界面与它发出的请求**，不是后端接口能力：`POST /admin/announcements` 的 `audience: 'account'` 契约不变，删除它才是破坏性变更。

强制机制：`admin/` 的发布用例断言请求体不含 `account` 且界面不存在范围选择控件；`docs/api/issue-106-announcements.md` 记录该范围约定。

### 2.4 目录职责与局部纪律

**【决策｜convention】**

`admin/` 的局部纪律由 `admin/AGENTS.md` 承接，与 `app/AGENTS.md` 同类：只增加约束，不降低根 `AGENTS.md` 的治理要求。管理端的可访问性基线、设计令牌、依赖锁定与验证要求在该文件中规定。

`admin/` 负责承载 EPIC-11 的各管理界面；单个界面的功能定义与验收标准由对应 issue 决定（例如用户资料治理见 #105），本 ADR 只决定工程形态与通用承载能力。

### 2.5 取代 ADR-01 的对应条款

**【记录｜recorded】**

本 ADR 部分取代 ADR-01：

- ADR-01 §2.2「代码仓库目录结构」——新增顶层 `admin/` 及其局部纪律文件；
- ADR-01 §2.5「客户端与服务端边界」——顶层边界由 `app/` 与 `server/` 变为 `app/`、`admin/`、`server/`，三者共用同一条 CI 流水线与分支策略。

ADR-01 其余条款（两仓结构、单主干、决策记录唯一来源、环境与凭据）不受影响，继续生效。

## 3. 不变量

### 3.1 服务端不承载管理界面

**【决策｜enforced】**

`server/` 不包含管理页的 HTML、样式或前端脚本，`GET /admin` 不返回页面内容。管理界面的任何改动都落在 `admin/`，不因「改一行 HTML 更快」而回到服务端字符串。强制机制：`server/test/admin-console.spec.ts` 断言响应不是 HTML，且 `server/src` 下不存在管理页资源。

### 3.2 权限校验在服务端

**【决策｜enforced】**

管理端的界面隐藏与按钮禁用都不是权限控制。所有管理接口继续由服务端校验会话与 `role`：无效会话返回 401，普通账号返回 403 / `ADMIN_REQUIRED`。管理端对 401/403 的处理是**退出并提示**，不是重试。

### 3.3 发布审计字段保持完整

**【决策｜enforced】**

管理端只提交 `audience`、`title`、`body`；`publisherId` 与 `publishedAt` 由服务端在写入时生成，客户端无法提供，也无法覆盖。全员公告的 `targetId`、`targetAccount` 为 `null`。

## 4. 推迟事项

**【记录｜recorded】**

| 推迟事项 | 触发重新评估的条件 |
|---|---|
| 管理端产物的发布与托管自动化（把 `admin/dist` 部署到静态目录、纳入发布 Runbook） | 首次需要在测试/生产环境提供管理端入口时；本 ADR 只决定承载方式与配置项，不含部署步骤 |
| 跨源托管与 CORS | 管理端必须部署到与 API 不同的来源时；需单独决定允许的来源、预检与凭据策略 |
| 管理端多角色与细粒度授权 | 出现管理员以外的运营角色时；当前只有 `admin` 单一角色 |
| 管理端路由与多页面结构 | 管理界面超过一个业务域、需要导航时；当前只有公告一个页面 |

## 5. 非目标

**【非目标｜recorded】**

本 ADR 不决定：

1. 管理端各业务界面的功能与验收标准（由 issue 决定，如 #105）。
2. 公告业务 API 的请求/响应契约与公告表结构（由 [Spec](../specs/INDEX.md) 与接口交接说明决定，本 ADR 不改变）。
3. 管理账号的发放方式（不允许自助注册，由开发者注册测试账号发放，见 #105）。
4. 用户端 App 的形态与实现。

## 6. 关联资料

- 关联 issue：[#121](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/121)，Epic #13（EPIC-11 管理后台）
- 被取代的条款：`ADR_01_仓库结构.md` §2.2、§2.5
- 接口交接：[#106 公告接口](../api/issue-106-announcements.md)
- 局部纪律：`admin/AGENTS.md`
- ADR 元规则：[README.md](README.md)；索引：[INDEX.md](INDEX.md)

本文件合入 `main` 后，管理后台的形态与边界以本 ADR 为准。
