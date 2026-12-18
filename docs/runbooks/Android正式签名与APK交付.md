# Android 正式签名与 APK 交付

关联 [#88](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/88)、EPIC-12 / #14。
上位文档：[发布与环境规范](../发布与环境.md)。分发渠道由 #91 定稿，本手册只管「打出可分发且可追溯的包」。

## 1. 范围与边界

| 本手册负责 | 不负责 |
| --- | --- |
| 正式签名配置、版本号、构建期拒绝、交付物生成 | 分发渠道与安装推广（#91） |
| 真机安装与同签名升级验证 | 生产环境部署与切换（#91） |
| 证书指纹登记与交接 | 应用商店上架 |

CI 的 `app:verify` 仍然构建 **debug 签名的 release 包**，只用于验证产物自带 JS bundle。那是验证产物，不是分发物。正式签名只有本手册这条路径，且必须在本机执行。

## 2. 签名密钥

### 2.1 生成（只做一次）

密钥由 Owner 在自己机器上生成，**不经过任何人转交**：

```powershell
& '<JDK17>\bin\keytool.exe' -genkeypair -v `
  -keystore 'D:\campus-ledger-keys\campus-ledger-release.jks' `
  -alias campus-ledger -keyalg RSA -keysize 4096 -validity 10000 `
  -storetype PKCS12 `
  -dname 'CN=Campus Ledger, OU=Student Project, O=Tongji University, L=Shanghai, ST=Shanghai, C=CN'
```

- 口令交互输入，**不要**写进命令行参数（会留在 shell 历史与进程列表）；
- PKCS12 下 keystore 口令与 key 口令相同；
- `validity 10000` 天（约 27 年），满足「密钥生命周期覆盖既有用户的升级需求」。

### 2.2 备份（必须，否则禁止发布）

1. `.jks` 文件复制到**第二个物理位置**（离线介质或另一台机器）；
2. 口令单独存密码管理器，与文件分开存放；
3. 在本 issue 记录「已备份、位置、日期」，**不记录口令**。

丢失密钥 = 已安装用户永远无法升级，只能卸载重装并迁就新包名。这是不可逆损失。

### 2.3 指纹登记

生成当天用下面命令取指纹，抄进 `app/android/release-signing.json`：

```powershell
& '<JDK17>\bin\keytool.exe' -list -v `
  -keystore 'D:\campus-ledger-keys\campus-ledger-release.jks' -alias campus-ledger
```

该文件只含公开信息（主体、算法、有效期、SHA-1/SHA-256），可以进仓库。发布脚本用它核对产物签名，防止用错密钥签出无法升级的包。

当前登记值：

| 项 | 值 |
| --- | --- |
| 主体 | `CN=Campus Ledger, OU=Student Project, O=Tongji University, L=Shanghai, ST=Shanghai, C=CN` |
| 算法 | RSA 4096 |
| 有效期 | 2026-11-18 至 2054-04-05 |
| SHA-256 | `13:BC:FE:7D:CD:0D:E9:79:36:C4:2A:3D:70:07:DD:36:BC:B1:67:81:F4:39:F4:E6:3C:12:A8:9D:2F:2D:9E:03` |

**更换密钥属于破坏性变更**：必须新开 issue，同步更新本文件、`assetlinks.json`（Android App Links 要求声明实际分发签名，见 Spec 02 第 60 条），并接受既有用户无法覆盖升级的后果。

## 3. 版本号

唯一来源是 `app/version.json`：

```json
{ "versionName": "1.0.0", "versionCode": 1 }
```

- Gradle 构建时读取，**缺失或格式非法直接失败**；
- `versionCode` 必须单调递增，发布脚本会与 `docs/releases/index.json` 里的历史值比对，相同或更小直接拒绝；
- 递增用 `npm run version:bump -- patch|minor|major`，不要手改。

## 4. 发布步骤

### 4.1 前置条件

- 当前在 `main`，工作区干净，且该提交通过 CI（发布脚本会拒绝非 main 与脏工作区）；
- 已安装 JDK 17 与完整 Android SDK（`ANDROID_HOME` 指向有效的 build-tools）；
- 有 keystore 与口令。

### 4.2 设置环境变量（本机终端，一次性）

```powershell
$env:API_BASE_URL = 'https://124.71.191.34'
$env:CAMPUS_LEDGER_KEYSTORE = 'D:\campus-ledger-keys\campus-ledger-release.jks'
$env:CAMPUS_LEDGER_KEYSTORE_PASSWORD = '<口令>'   # 只在这里输，不要写进文件
$env:CAMPUS_LEDGER_BUILDER = '<你的名字>'
```

`API_BASE_URL` 必须是 HTTPS 且不是内网/回环地址，否则 Gradle 与脚本都会拒绝。

### 4.3 执行

```powershell
npm run release:android
```

脚本按顺序做：来源检查 → 版本递增校验 → 签名与地址校验 → Gradle 构建（自动置 `CAMPUS_LEDGER_PRODUCTION=true`）→ `apksigner` 验签并比对登记指纹 → 计算 SHA-256 → 生成交付目录 → 写入发布记录。

正式构建仅打包 `arm64-v8a` 和 `armeabi-v7a`。验签后使用同一版 Android Build Tools 的 `aapt dump badging` 核对包名、版本与 ABI，复核已有 APK 时也执行。ABI 随产物写入 BUILD-INFO 和发布记录。模拟器另按 [README](../../README.md) 的调试步骤构建，保留默认开发架构。

### 4.4 提交

发布记录与版本文件要入库：

```powershell
git add app/version.json docs/releases
git commit -m "release: Android 1.0.0 (1)"
```

APK 本身**不进仓库**（`dist/` 已在 `.gitignore`），通过约定的分发渠道交付。

## 5. 交付物

`dist/release/<versionName>-<versionCode>/` 下：

| 文件 | 内容 |
| --- | --- |
| `CampusLedger-<versionName>-<code>.apk` | 正式签名安装包 |
| `SHA256SUMS.txt` | APK 校验值 |
| `BUILD-INFO.md` | 版本、来源提交、构建时间、构建人、API 地址、证书与校验值 |
| `INSTALL.md` | 安装与升级步骤、安装后自检 |

同时更新 `docs/releases/<versionName>.md` 与 `index.json`。这两份是「发过什么」的权威记录，回滚时靠它定位上一版。

## 6. 安装与升级

### 6.1 从开发签名包切换（只发生一次）

内测包用 `CN=Android Debug` 证书，与正式签名不同，**系统不允许覆盖安装**（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`）。必须先卸载：

```bash
adb uninstall com.campusledger
adb install CampusLedger-1.0.0-1.apk
```

卸载清除本地登录态，账目在后端不受影响。这一步要提前告知测试同学，否则会当成「安装包坏了」。

### 6.2 同签名升级

后续版本可以直接覆盖，数据保留：

```bash
adb install -r CampusLedger-1.0.1-2.apk
```

### 6.3 安装后自检

1. 应用信息里版本号与 `BUILD-INFO.md` 一致；
2. 登录后确认请求打到 `API_BASE_URL` 指向的地址；
3. 记一笔账并从云端读回，确认写入链路。

## 7. 回滚

APK 不支持「降级安装」：`versionCode` 更低的包会被系统拒绝。回滚只有两条路：

1. **发一个更高 versionCode 的修复版**（推荐）。用 `version.bump` 递增后重新走发布流程，这不影响已经升级的用户继续覆盖；
2. 卸载后安装旧版。会清掉本地会话，仅在其他手段不可行时使用。

回滚时同样要更新 `docs/releases/index.json`，让记录与实际分发一致。

## 8. 常见失败

| 报错 | 原因 | 处理 |
| --- | --- | --- |
| `缺少 …/version.json` | 版本文件没提交 | 确认 `app/version.json` 在仓库里 |
| `versionCode 必须递增` | 忘了递增或复用旧值 | `npm run version:bump -- patch` |
| `生产构建必须提供正式签名` | 环境变量没设 | 检查 `CAMPUS_LEDGER_KEYSTORE` 与口令变量 |
| `生产构建必须设置 API_BASE_URL` | 忘了设地址 | 设为 HTTPS 地址 |
| `必须是 HTTPS` | 用了 `http://` 或内网地址 | 换成 #86 定稿的公网地址 |
| `产物签名与登记的正式证书不一致` | keystore 指错，用了旧密钥 | 核对 `CAMPUS_LEDGER_KEYSTORE` 与 `release-signing.json` |
| `Keystore was tampered with, or password was incorrect` | 口令错，或 PKCS12 的 key 口令与 store 口令不一致 | 重新输入；不要分别改两个口令 |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | 设备上是开发签名包 | 先 `adb uninstall com.campusledger` |

## 9. 与 CI 的关系

CI 不持有生产密钥，`app:verify` 的 `assembleRelease` 继续用 debug 签名，产物只作验证。加入正式签名后，以下行为保持不变：

- 未设 `CAMPUS_LEDGER_*` 变量时，release 签名回落到 debug，CI 与本地 `preflight:app` 无需改动；
- 只有显式设置 `CAMPUS_LEDGER_PRODUCTION=true`（由发布脚本设置）才强制要求密钥与 HTTPS 地址。

这样做的代价是「release」这个词有两种含义，所以每次交付都要用 `apksigner verify --print-certs` 核对证书，不能只看文件名。
