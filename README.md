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

## 协作流程

need → issue → 分支 → MR → Owner 评审合并。分支保护、标签体系、issue/MR 模板与 glab 命令基线见根 `AGENTS.md` 与 `docs/issue与epic管理.md`。
