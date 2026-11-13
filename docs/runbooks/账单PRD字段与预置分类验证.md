# 账单 PRD 字段与预置分类验证

适用：#51，配合 [Spec 03 §15](../specs/spec_03_记账模型与写入契约.md) 与[接口交接](../api/issue-51-ledger-prd-fields.md)。本批有 schema 变化，必须跑真实 MySQL 带数据升级。

## 本地命令

在仓库根目录（Node 22.23.4，Docker 可用）：

```cmd
npm run preflight:server
npm run preflight:db
npm run preflight:db:groups -- ledger
```

`preflight:db` 会自建一次性 MySQL 8.4.11 实例；也可用 `MIGRATION_MYSQL_URL` 或 `MIGRATION_MYSQLD` 指向隔离实例。禁止对开发/演示库执行。检查组 `ledger` 包含本批的两类真实检查：`#51 PRD 字段迁移恢复`（带数据升级、部分 DDL 失败恢复）与 `#51 PRD 展示字段与预置分类`（真实 HTTP）。

## 迁移检查要点

1. 空库先部署**不含本批迁移**的完整历史链，插入旧账号、旧分类、旧账目（显式列名、不引用新列）。
2. 应用 `20261113120000_issue51_prd_fields`，核对：旧账目 `scene IS NULL`、`source='manual'`；旧分类 `is_preset=0`；金额、方向、日期、商户、备注、版本完全不变；重复 deploy 不改历史。
3. 旧服务兼容：升级后用显式列名插入一条新账目（不带 `scene`/`source`/`is_preset`），数据库默认值补齐且读取正常。
4. 部分 DDL 失败：两条 `ALTER` **分别**中断（边界 1 在 `ledger_entries` 两列之后、边界 2 在 `categories.is_preset` 之后），用 `information_schema.COLUMNS` 断言实际已存在的列数与边界对应，确认迁移非零退出、`_prisma_migrations` 记录 `finished_at=NULL`、旧数据未变、重试报 `P3009`；按[数据库迁移手册](数据库迁移.md)在独占测试库重建后重放，不自动 down 或 resolve。

## HTTP 检查要点

1. 用免验证码注册创建新账号并登录，`GET /categories` 应恰好返回 10 个分类且全部 `isPreset=true`，收入含「退款」。
2. 删除或改名任一预置分类返回 `409 / CATEGORY_PRESET`，分类表无变化、无幂等回执；创建同名分类返回 `CATEGORY_NAME_CONFLICT`。
3. 创建支出（带 `scene`）、支出（无场景）、收入各一笔；`GET /ledger/entries` 的 `totalCount`、`totals` 覆盖全部筛选结果，`limit=2` 与翻页不改变 `totalCount`；`scene`/`source` 与写入一致。
4. `PATCH` 写入与清空场景后，列表与详情同步；收入账目带非空场景返回 `400 / INVALID_SCENE`；请求中带 `source` 返回 `400 / INVALID_REQUEST`；编辑后 `source` 不变。
5. 真实导入确认流程（`server/test/migration/import-review.mjs`）断言新账目 `source='wechat'`、`scene=null`，编辑后来源仍为 `wechat`；不得用 SQL 直改字段冒充写入。该断言位于 `import` 组，需 `npm run preflight:db` 全量或 `npm run preflight:db:groups -- ledger import` 才会执行。
6. 任一查询 SQL 失败时整体返回 503，不得显示零账单或缺少 `totalCount` 的成功响应。

## 人工验收

完整后端 + Android 模拟器按 PRD 截图 12/20/21/35/36/37/09 逐项核对：合计行「共 N 笔」、来源标签、场景 chips（仅支出/餐饮）、日期与分类选择器、记一笔、详情编辑与删除确认。验收记录写入 MR 自测说明。
