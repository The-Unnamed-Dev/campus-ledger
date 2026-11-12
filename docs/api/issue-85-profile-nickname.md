# #85 本人资料昵称接口

本批交付 [#85](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/85) 的后端能力。资料规则见 [Spec 02 §8–9](../specs/spec_02_账号认证与资料边界.md#8-个人资料与头像)，实现见 [UsersModule](../../server/src/users/users.module.ts)。Android 首页、个人信息弹层和真实端到端联调由 #85 的后续批次完成。手机号绑定另行排期。

## 读取和保存

在开发或测试环境完成迁移后启动服务，用普通用户的真实登录会话联调。两条路由均需 `Authorization: Bearer <token>`，响应为 `Cache-Control: no-store`。操作对象由会话确定，资料表单不发送用户 ID 或账号。

`GET /users/me` 返回 200，例如：

```json
{
  "data": {
    "userId": "0123456789abcdef0123456789abcdef",
    "account": "example_user",
    "nickname": null,
    "school": "同济大学",
    "grade": "一年级",
    "version": 3,
    "avatarUrl": null
  }
}
```

`nickname` 是字符串或 `null`。尚未设置时，首页可用 `account` 显示，编辑框保持空白。客户端用服务端返回的 `version` 保存资料。

`PATCH /users/me` 需要 `Content-Type: application/json` 和 `Idempotency-Key: <本次操作的随机键>`。请求至少包含一个资料字段，下面是仅修改昵称的请求：

```json
{ "version": 3, "nickname": " 青禾同学 " }
```

成功返回 `200 {"data":{"saved":true,"version":4}}`。重新读取可获得服务端去除首尾空白后的值。可同时发送 `school`、`grade`。省略的字段保持原值，只有学校与年级支持 `null` 清空。昵称可以重名，也可以包含 emoji，按 Unicode 码点计数。

## 错误与重试

| 响应 | 客户端处理 |
| --- | --- |
| 400 `VALIDATION_ERROR` | 若 `error.details` 指向 `nickname`，用约束名区分提示。`isNotEmpty` 提示「请填写昵称」。`profileText20` 表示类型、长度或字符非法，提示填写 1～20 个有效字符。显式 `null` 无法保存。 |
| 401 `AUTHENTICATION_FAILED` | 按既有会话失效流程处理。 |
| 409 `HTTP_ERROR` | 资料版本已变。重新读取，确认新内容后用新键和当前版本提交。 |
| 409 `IDEMPOTENCY_CONFLICT` | 原键已绑定其他内容或操作。保持原请求身份以核对未知结果。 |
| 404 `NOT_FOUND` | 旧回执已过期，重新读取确认当前资料。 |
| 503 `SERVICE_UNAVAILABLE` 或网络响应丢失 | 结果可能未知。用原键、原版本和原请求内容确认，再读取当前资料。同键重放返回首次保存回执。 |

头像继续使用[个人资料与头像操作手册](../runbooks/个人资料与头像.md)的独立上传接口，并与文本资料共用版本号。如果一次界面操作要提交两条请求，第二条应使用第一条确认返回的版本；分别处理两条请求的结果。两条请求可能只有一条已成功。

## 升级验证与回退

先迁移数据库，再发布支持昵称的服务，最后启用客户端的昵称提交。旧客户端省略字段时仍可读写；新增字段前后的同键旧请求使用相同指纹。回退时先停止客户端发送昵称，再回退服务并保留已迁移的数据库及昵称。如果回退前的昵称提交结果未知，旧服务返回 400 不能说明原操作未执行。恢复支持昵称的服务后，用原键和原请求内容确认，再读取资料。

迁移失败或结果未知时，停止发布并确认原任务已退出，核对新增列定义、既有资料与迁移历史，按 [Spec 01 §5](../specs/spec_01_数据库迁移与恢复.md#5-失败与恢复契约) 恢复。迁移只有一条原子 DDL；列存在而迁移历史未确认时也必须核对，不能直接重跑。

实际旧版兼容检查使用未包含昵称功能的 `a672706bf0712c48c2d43599aa312da16135d4ca` 构建。分别构建两个版本的服务后，在新版本仓库根目录运行：

```powershell
node --experimental-strip-types server/test/migration/profile-nickname-compatibility.mjs "<已构建的旧版 server 目录>"
```

脚本使用[独占 MySQL 8.4.11](../runbooks/数据库迁移.md)，验证带资料和成功回执升级、旧服务读写、跨版本重放及重复迁移。
