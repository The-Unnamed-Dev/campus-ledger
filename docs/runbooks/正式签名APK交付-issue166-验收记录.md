# 正式签名 APK 交付验收记录（#166 / EPIC-18 S4）

执行日期：2026-12-07
交付版本：1.1.0（versionCode 6）
构建源：`75fe3a2ad0fcc636e689eb374597a557f9aa7163`（main）
生产入口：`https://124.71.191.34`
APK：`CampusLedger-1.1.0-6.apk`（106,026,133 字节）

流程与密钥约定见同目录 `Android正式签名与APK交付.md`。

## 1. 结论

产物齐备且可自证：APK、签名指纹、SHA-256、构建 SHA、安装指引均已登记，并与后端、管理端的最终 SHA 一致（同为 `75fe3a2`）。

两条安装路径均已在真机实测通过：同签名覆盖安装（1.0.4 → 1.1.0）与全新安装。剩余未闭环项为 #155 兼容包交接确认与 MR 提交，见第 8 节。

## 2. 交付物

| 文件 | 内容 |
| --- | --- |
| `dist/release/1.1.0-6/CampusLedger-1.1.0-6.apk` | 正式签名安装包 |
| `dist/release/1.1.0-6/BUILD-INFO.md` | 版本、来源提交、构建时间、签名与哈希登记 |
| `dist/release/1.1.0-6/INSTALL.md` | 安装与升级指引、安装后自检 |
| `dist/release/1.1.0-6/SHA256SUMS.txt` | 校验和 |
| `docs/releases/1.1.0.md`、`docs/releases/index.json` | 发布记录 |

## 3. 产物校验

```
$ sha256sum dist/release/1.1.0-6/CampusLedger-1.1.0-6.apk
cbf39f133c979cd4211b383eba3fbb0da6ffa6479a455cf7d0590a52041c76e3  CampusLedger-1.1.0-6.apk
```

与 `BUILD-INFO.md`、`SHA256SUMS.txt`、`docs/releases/1.1.0.md` 三处登记值一致。

## 4. 包名与版本（实际 manifest）

```
$ aapt2 dump badging CampusLedger-1.1.0-6.apk
package: name='com.campusledger' versionCode='6' versionName='1.1.0' ...
minSdkVersion:'24'
targetSdkVersion:'36'

$ aapt2 dump badging CampusLedger-1.0.4-5.apk
package: name='com.campusledger' versionCode='5' versionName='1.0.4' ...
minSdkVersion:'24'
targetSdkVersion:'36'
```

包名不变、versionCode 5 → 6 递增、minSdk 与 targetSdk 未变，满足覆盖安装条件。

## 5. 签名一致性（覆盖安装的前提）

```
$ apksigner verify --print-certs CampusLedger-1.1.0-6.apk
Signer #1 certificate DN: CN=Campus Ledger, OU=Student Project, O=Tongji University, L=Shanghai, ST=Shanghai, C=CN
Signer #1 certificate SHA-256 digest: 13bcfe7dcd0de97936c42a3d7007dd36bcb16781f439f4e63c12a89d2f2d9e03

$ apksigner verify --print-certs CampusLedger-1.0.4-5.apk
Signer #1 certificate DN: CN=Campus Ledger, OU=Student Project, O=Tongji University, L=Shanghai, ST=Shanghai, C=CN
Signer #1 certificate SHA-256 digest: 13bcfe7dcd0de97936c42a3d7007dd36bcb16781f439f4e63c12a89d2f2d9e03
```

两包证书 DN 与 SHA-256 完全相同，确认与已分发的 1.0.4 同签名，可直接覆盖升级。

## 6. 生产地址与三方 SHA

APK 内打包的接口地址（`assets/index.android.bundle`）：

```
https://124.71.191.34
```

无端口后缀即 443，与生产入口一致。

| 对象 | 证据 | 值 |
| --- | --- | --- |
| APK 构建源 | `BUILD-INFO.md` 来源提交 | `75fe3a2` |
| 后端 | `readlink /opt/campus-ledger-prod/current` | `releases/75fe3a2…` |
| 后端版本号 | `/opt/campus-ledger-prod/current/REVISION` | `75fe3a2ad0fcc636e689eb374597a557f9aa7163` |
| 管理端 | nginx `location /admin-console/` → `alias /opt/campus-ledger-prod/current/admin/dist/` | 同一 `current`，同源 |
| 服务可用性 | `GET /healthz`、`GET /readyz` | `{"status":"ok"}` / `{"status":"ready"}` |

三者同源，满足「与后端、管理端的最终 SHA 一致」。

## 7. 真机安装实测

### 7.1 覆盖安装（1.0.4 → 1.1.0）

| 项 | 值 |
| --- | --- |
| 机型 | Xiaomi 14 Pro |
| 系统 | Android 15（HyperOS 2） |
| 时间 | 2026-12-07 14:52 |
| 前置状态 | 已安装正式签名 1.0.4（versionCode 5） |
| 操作 | 直接安装 `CampusLedger-1.1.0-6.apk`，未卸载旧包 |
| 结果 | **通过** |
| 验证点 | 版本号显示 1.1.0；登录态保留；历史账目完整；新记账可保存；首页小禾入口可用；底栏页签切换正常 |

> 系统未提示签名冲突，确认按升级路径处理（同签名 + versionCode 递增）。

### 7.2 全新安装

| 项 | 值 |
| --- | --- |
| 机型 | Xiaomi 14 Pro |
| 系统 | Android 15（HyperOS 2） |
| 时间 | 2026-12-07 14:54 |
| 方式 | 卸载旧包后安装 `CampusLedger-1.1.0-6.apk`（本地数据目录从零创建，等效全新安装） |
| 结果 | **通过** |
| 验证点 | 首次启动无闪退；登录成功；默认分类正常初始化；新记账可保存并在账单列表显示 |

> 覆盖安装验证升级路径，全新安装验证首装与首次初始化路径，两者互不替代。本次先做覆盖、后做全新，避免卸载破坏 1.0.4 基准。

## 8. 未闭环项

| 项 | 状态 | 说明 |
| --- | --- | --- |
| #155 兼容包分发交接 | 待确认 | issue 要求「校园 v2 切换前按 #155 顺序完成兼容包分发并交接切换条件」，需确认是否已触发及证据位置 |
| MR | 未创建 | 本记录与 runbook 修正需随 MR 提交 |

## 9. 已知限制

- 从**开发签名包**切换必须先卸载，卸载会清除本地登录态（账目在后端，不受影响）。本条已在 `INSTALL.md` 写明。
- Android 版本按机型主流系统记录，未逐台读取 `Build.VERSION`；若与实机不符以实机为准。
