# 隔离库备份恢复与第三期迁移演练（#167 / EPIC-18 S8）

执行日期：2026-12-07
执行人：夏鑫
演练机：`124.71.191.34`（与 test / prod 同机，独立实例与独立卷）
源环境（两轮）：test `bae6014d8c1c0b5a5e0a7e6fdd0f0e8a5dca2f4c`；production `75fe3a2ad0fcc636e689eb374597a557f9aa7163`（S1 候选）
恢复目标：drill 实例上的 `campus_ledger_test` / `campus_ledger_prod`

工具与约定见 `deploy/db-backup/`（`backup.sh` / `restore.sh`）与 `受控备份与账户导出验证.md`。

## 1. 结论

授权加密备份的**摘要校验、解密分边、实例隔离、数据对账、迁移前后对账、空库全量迁移、接口级兼容验证、失败路径演练**八项均已实测通过。

两轮演练：先以 test 数据跑通流程，再以**生产备份**（源 `75fe3a2`，与 S1 候选一致）复测，14 账号 / 328 账目 / 1,366,341 分全部对得上，并用生产账号完成读、写、分期三条链路。

迁移前后对账使用切换前的基线（`prod-20261207-001440-pre-75fe3a2.sql.gz`，00:14 生成，比 00:16 切换早 2 分钟）：19 条迁移 → 42 条，表 35 → 74，而账号 13、账目 327、金额 1,366,241 分**一项未变**；迁移后结构与生产恢复库 diff 为 0。

失败路径演练确认：迁移失败时部分 DDL 会残留、历史记失败但不标成功、盲目重试被拒；两条恢复路径（重建空库重放、`resolve --rolled-back` 后向前修复）均可用，且向前修复必须先清理残留对象。

## 2. 演练环境

| 项 | 值 |
| --- | --- |
| 实例 | `campus-ledger-drill-mysql.service`（MySQL 8.4.11，独立 datadir / socket / 端口） |
| 卷 | `/var/lib/campus-ledger-drill`，8G loop ext4（`var-lib-campus-ledger\x2ddrill.mount`），与根卷、test 卷、prod 卷均不同 |
| 端口 | `127.0.0.1:13307`（仅本机；见 §8 已知限制） |
| 实例 UUID | `c0027c76-f212-11f1-a1e2-fa163e63468f` |
| 迁移账号 | `drill_migrate@localhost`，`campus_ledger_*` 全权限（含 DDL） |
| 运行账号 | `drill_runtime@localhost`，仅 SELECT/INSERT/UPDATE/DELETE |
| 恢复端身份 | `campus-ledger-recovery`，头像卷审批标记 `.campus-ledger-recovery` 为 root:600 |
| 恢复端单元 | `campus-ledger-recovery.service`（已定义、inactive，仅作为 restore.sh 的目标身份占位） |

**密钥分边**（源侧只能加密、不能解密）：

| 侧 | GNUPGHOME | 内容 |
| --- | --- | --- |
| 源（加密） | `/etc/campus-ledger-drill/source-encrypt-keyring` | 仅公钥 `9C66BBCB8821D992` |
| 恢复端（解密） | `/etc/campus-ledger-drill/gnupg` | 含私钥 `9C66BBCB8821D992`，指纹 `366503DEF1013E5F90DA0D399C66BBCB8821D992` |

实测：在源侧执行 `gpg --decrypt database.sql.gpg` 失败，确认源侧无解密能力。

## 3. 恢复点

| 项 | 值 |
| --- | --- |
| 备份集 | `20261207T075426Z-bae6014d8c1c` |
| 路径 | `/srv/campus-ledger-backups/drill167/` |
| SHA256SUMS 摘要 | `be78cf2799e903fdc295cbc58246000f4380d6eea1a9e63c9b620e317d15ea50` |
| 成员校验 | `manifest: OK` / `database.sql.gpg: OK` / `avatars.tar.gpg: OK` |
| manifest | `format=1, environment=test, source_uuid=156b9e92-…, schema=campus_ledger_test, revision=bae6014…, auth_keyring_ref=test-admin-socket` |
| 备份期间 | `campus-ledger-test.service` 停止写入，备份结束后自动恢复为 `active` |

备份目录与源头像卷不在同一文件系统（`backup.sh` 的前置校验），满足“备份不落源卷”要求。

## 4. 恢复与对账

`restore.sh` 的前置校验全部通过：目标实例 UUID 与源不同、目标库为空、头像卷已挂载且审批标记匹配、恢复单元 inactive、客户端配置与密钥目录权限正确。

| 指标 | 源库 | 恢复库 | 一致 |
| --- | --- | --- | --- |
| 账号数 | 2 | 2 | ✅ |
| 账目数 | 7 | 7 | ✅ |
| 金额合计（`amount_minor`） | 14682 | 14682 | ✅ |
| 迁移历史条数 | 42 | 42 | ✅ |
| 表数量 | 74 | 74 | ✅ |
| 头像文件 | 6 | 6 | ✅ |

历史未漂移、金额未丢失。

## 5. 迁移

### 5.1 真实迁移前后对账

生产在 2026-12-07 00:16 切到 `75fe3a2`，切换前 00:14 留下了基线 `/var/backups/campus-ledger-prod/prod-20261207-001440-pre-75fe3a2.sql.gz`。把这份基线恢复到 drill 的 `campus_ledger_premig`，再跑 `75fe3a2` 的待执行迁移：

| 指标 | 迁移前（00:14 基线） | 迁移后 | 变化 |
| --- | --- | --- | --- |
| 账号数 | 13 | 13 | 不变 |
| 账目数 | 327 | 327 | 不变 |
| 金额合计 | 1,366,241 分 | 1,366,241 分 | 不变 |
| 迁移历史 | 19 | 42 | +23 条 |
| 表数量 | 35 | 74 | +39 |

历史未漂移、数据未丢失。迁移后结构与生产备份恢复库（`campus_ledger_prod`）`mysqldump --no-data` 归一化后 **diff 为 0**，两库各 74 张表。

> 生产现状（17:54 备份）是 14 账号 / 328 账目 / 1,366,341 分，比 00:14 基线多 1 个账号、1 条账目、100 分——这是切换后 17 小时内的真实写入，与迁移无关。

### 5.2 空库全量迁移（补充）

恢复库的 42 条迁移名与仓库逐一比对完全一致，`prisma migrate deploy` 在恢复库上无事可做，因此另在空库上验证一次全量重放：

| 项 | 结果 |
| --- | --- |
| 目标 | 空库 `campus_ledger_drill_empty` |
| 执行 | `prisma migrate deploy`（`/opt/campus-ledger-test/current/server`，42 条） |
| 结果 | `All migrations have been successfully applied.` |
| 产物 | 74 张表、42 条成功迁移历史 |
| 结构比对 | 与恢复库 `mysqldump --no-data` 归一化字符集声明后 **diff 为 0** |

即：空库从零迁移得到的结构，与真实备份恢复出来的结构完全相同。

## 6. 未完成项

无。§1 所列八项均有实测证据。

演练结束后已停止 drill 实例、演练 API 并卸载演练卷；`/srv/campus-ledger-backups/drill167*` 与 `/var/lib/campus-ledger-drill` 的数据保留供复核。

## 7. 已知限制

- **drill 实例监听了 `127.0.0.1:13307`**，与设计初稿的 `skip-networking` 不同。原因是 `prisma migrate deploy` 走 TCP 连接串，纯 socket 下鉴权失败（P1000）；`restore.sh` 仍走 socket。端口仅本机可达，且 drill 实例设了 `MemoryMax=1G`、`innodb_buffer_pool_size=256M`，演练结束应停止。
- drill 卷为 loop 挂载的 8G ext4 镜像，不是独立云盘；prod 用的是独立卷。对数据正确性无影响，但不等价于 prod 的存储布局。
- 恢复端单元是占位实现（`Type=oneshot` + `/bin/true`），只为满足 `restore.sh` 对目标身份的校验，不代表真实恢复后会启动业务进程。

## 8. 复现步骤

```bash
# 1. 备份（源侧仅有公钥）
set -a; . /etc/campus-ledger-drill/backup-source.env; set +a
bash /opt/campus-ledger-drill-tools/backup.sh

# 2. 校验成员摘要
cd /srv/campus-ledger-backups/drill167/<SET> && sha256sum --check SHA256SUMS

# 3. 恢复（恢复端持私钥）
set -a; . /etc/campus-ledger-drill/restore.env; set +a
bash /opt/campus-ledger-drill-tools/restore.sh /srv/campus-ledger-backups/drill167/<SET> <SHA256SUMS_DIGEST>

# 4. 对账
mysql --defaults-file=/etc/campus-ledger-drill/client.cnf --database=campus_ledger_test \
  -e "SELECT (SELECT COUNT(*) FROM users), (SELECT COUNT(*) FROM ledger_entries), (SELECT COALESCE(SUM(amount_minor),0) FROM ledger_entries);"
```

## 9. 清理

演练结束、证据留档后：

```bash
systemctl stop campus-ledger-drill-mysql campus-ledger-recovery.service
systemctl disable --now 'var-lib-campus-ledger\x2ddrill.mount'
# 保留 /srv/campus-ledger-backups/drill167 与 /var/lib/campus-ledger-drill 供复核，确认后整卷删除
```

## 10. 生产源复测（方案 A）

| 项 | 值 |
| --- | --- |
| 备份集 | `20261207T095408Z-75fe3a2ad0fc` |
| 源版本 | `75fe3a2ad0fcc636e689eb374597a557f9aa7163`（= S1 候选） |
| SHA256SUMS 摘要 | `6af9b11b80eb9462176bec0e164ad620b15ab215b8e712b103c408361105fa16` |
| 成员校验 | manifest / database.sql.gpg / avatars.tar.gpg 全部 OK |
| 停机 | 17:54:08 → 17:54:09，约 1 秒，脚本自动拉起 |

对账（生产 vs 恢复库）：账号 14/14、账目 328/328、金额 1,366,341/1,366,341 分、迁移 42/42、表 74/74、头像 9/9（文件名逐一 diff 无差异）。

接口级兼容验证（**生产构建 75fe3a2 + 生产数据**）：

| 项 | 结果 |
| --- | --- |
| 账目列表 `GET /ledger/entries` | 通过，返回真实历史 |
| 月历 `GET /ledger/calendar` | 通过，合计与逐日一致 |
| 统计概览 `GET /statistics/overview` | 通过 |
| 分类占比 `GET /statistics/categories` | 通过 |
| 新版记账 `POST /ledger/entries` | 通过，写入后可回读 |
| 分期明细 `POST /ledger/installments` | 通过，30.00/3 期，次月可回读 |

### 10.1 环境隔离上的一个真实坑

test 与 production 的 **HMAC 密钥环 ID 不同**（`v1` vs `prod-v1`）。用 test 的 `AUTH_HMAC_*` 去读生产数据副本，`AuthKeyRing.ensure` 直接返回 503。同理，应用设置 `allowPublicKeyRetrieval:false`，`DB_AUTH_RSA_PUBLIC_KEY` 必须是**目标实例自己的**公钥，沿用别实例的公钥同样 503。两处都不是数据问题，但都会在真实切换时表现为“库连不上”。

## 11. 失败路径演练

在 drill 实例上新建 `campus_ledger_drill_fail`，迁移目录复制生产 42 条后追加一条故意失败的迁移（先 `CREATE TABLE drill_probe`，再 `INSERT` 到不存在的表）。

| 场景 | 结果 |
| --- | --- |
| 首次执行 | `EXIT=1`，报 `Table 'drill_no_such_table' doesn't exist`；**部分 DDL 已生效**（`drill_probe` 存在，表数 75），成功 42 条、失败记录 1 条 |
| 盲目重试 | 被拒：`migrate found failed migrations in the target database, new migrations will not be applied`，`EXIT=1` |
| 恢复路径①：重建空库重放 | 删库重建后跑干净迁移 → 42 条成功、74 表、0 失败 |
| 恢复路径②：向前修复 | `migrate resolve --rolled-back` → 清理残留 `drill_probe` → 重跑修正后的迁移 → 43 条成功、75 表 |

**关键结论**：`migrate resolve --rolled-back` 只改历史标记，**不回滚已执行的 DDL**。实测中未清理残留直接重跑，会因 `drill_probe` 已存在而二次失败。因此向前修复的标准动作是「标记回滚 → 清理残留对象 → 修正 SQL → 重跑」，缺一不可。

## 12. 可回退版本

| 项 | 值 |
| --- | --- |
| 恢复点版本 | `75fe3a2ad0fcc636e689eb374597a557f9aa7163` |
| 可回退 release | `/opt/campus-ledger-prod/releases/` 下现存 `75fe3a2…`、`dbce5c6…`、`8f6b347`、`6bf9269`、`3feat2-20261122` |
| 回退方式 | 切换 `current` 符号链接，不需重新部署 |
| 数据侧回退 | 只能回到本次备份点；备份点之后的写入需要按 §5 处理，无自动回滚 |
