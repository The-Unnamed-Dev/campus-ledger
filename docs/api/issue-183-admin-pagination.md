# 管理后台列表分页与总数

[管理后台 #183](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/183) · [管理后台形态](../adr/ADR_03_管理后台形态.md) · [备份与导出契约](../specs/spec_15_受控备份与账户数据导出.md)

## 管理查询

同源管理端使用管理员 Bearer 会话。以下 GET 接口增加可选查询参数 `page`，旧参数、行字段和排序沿用各接口交接。总数只统计本次查询可见的记录。

| 路径与实现 | 统计范围 |
| --- | --- |
| [/admin/users](../../server/src/users/admin-users.ts) | [用户查询](issue-105-admin-users.md)的全部筛选条件取交集，包含管理员 |
| /admin/users/:id/audit | 该目标用户的操作记录 |
| [/admin/announcements](../../server/src/announcements/announcements.ts) | [管理员发布记录](issue-106-announcements.md)，含定向公告 |
| [/admin/ai-credentials/audit](../../server/src/ai/ai-credential.service.ts) | [当前环境的密钥操作](issue-108-ai-credentials.md) |
| [/admin/backups](../../server/src/backup-export/backup-export.service.ts) | 具备备份查阅权限时可见的备份任务 |
| /admin/account-exports | 有账户导出权限的当前管理员本人发起的任务，条数按任务计算 |
| /admin/backup-export/audit | [授权范围](issue-107-backup-export.md)内的备份、导出及权限审计 |

`GET /admin/ai-credentials` 仍返回完整脱敏槽位列表，管理端按槽位总数在本地分页，启用数量独立显示。App 公告及未读标记接口不接受页码。

## 请求与响应

`page` 为从 1 开始的十进制正整数，最多 9 位，不带前导零，与 `before` 互斥。每页固定 20 条。省略 `page` 继续按旧游标协议返回 `items, nextBefore`，不额外计数。

在本地或测试环境以不存在的账号前缀查询，可复现空结果。

```http
GET /admin/users?account=unusedfixture183&page=1
Authorization: Bearer <管理员令牌>
```

```json
{"data":{"items":[],"page":1,"total":0}}
```

页码模式返回 `items`、实际页码 `page` 和筛选后总条数 `total`。超出末页返回末页，空结果为第 1 页。每次请求独立读取，期间新增或修改数据可改变总数和记录所在页。重新筛选或刷新从首页读取。实现见[分页查询](../../server/src/common/admin-page.ts)及[管理端调用](../../admin/src/api/endpoints.ts)。

## 失败与联调

非法页码、重复参数或与游标混用返回 400 / `VALIDATION_ERROR`。原有业务参数校验及 401、403、404 语义不变。无权访问的列表不返回总数。查询超时或 5xx 时可重试读取，查询失败不推断总数为零。管理端首屏以公告查询验证管理员身份，失败时沿用原登录失败提示，重新登录即可重试。

先升级服务端，再升级管理端，回退先还原管理端。旧服务端会拒绝页码参数。使用隔离数据验证第 20、21 条、筛选及权限切换，备份与导出权限配置见[验证手册](../runbooks/受控备份与账户导出验证.md)。不改变数据库结构、写入接口或导出内容。
