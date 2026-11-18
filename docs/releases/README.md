# 发布记录

每次正式签名发布在这里留一条记录，由 `npm run release:android` 自动写入，不要手改结构。

- `index.json`：已发布版本的机读清单。`release-apk.mjs` 读它校验 `versionCode` 是否递增，坏了会导致重复版本号或拒绝发布。
- `<versionName>.md`：人读记录，含更新说明与构建信息。

## 字段

| 字段 | 含义 |
| --- | --- |
| `versionName` / `versionCode` | 与 `app/version.json` 一致 |
| `commit` | 构建来源提交，必须能在 main 上查到 |
| `builtAt` / `builder` | 构建时间与构建人 |
| `apkSha256` | APK 文件校验值 |
| `signingSha256` | 签名证书指纹，必须等于 `app/android/release-signing.json` |
| `apiBaseUrl` | 该版本内置的接口地址 |
| `channel` | 分发渠道，生产分发由 #91 定稿前一律 `internal` |

## 回滚

APK 不能降级安装。需要回滚时发一个更高 `versionCode` 的修复版，并在这里新增记录，不要删除历史条目。
