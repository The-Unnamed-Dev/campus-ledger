# S9 公网真机验收与 APK 二维码分发 —— #168 验收记录

- Issue：[EPIC-18][S9] 完成公网真机验收和 APK 二维码分发 (US-101/208/506/801)
- 负责方：夏鑫（测试与 APK）
- 环境：生产 `https://124.71.191.34`（ECS 外访问，蜂窝网络）
- 交付版本：**1.1.1 (versionCode 7)**，来源提交 `6b0a4b2`（main）
- 记录日期：2026-12-07 18:52 ～ 2026-12-08 08:20

## 1. 交付物

| 项 | 值 |
| --- | --- |
| 二维码内容 | `https://124.71.191.34/download/`（短链，跨版本不变） |
| 二维码文件 | `download-qr.png` / `download-qr.svg`（370×370，误差等级 M） |
| 下载短链 | `https://124.71.191.34/download/` → 302 → `/download/1.1.1-7/` |
| 兼容旧码 | `/download/1.1.0-6/`、`/download/`、`/download` 均 302 到当前版本，已发出去的旧二维码继续可用 |
| APK | `CampusLedger-1.1.1-7.apk`，106,023,357 字节 |
| APK SHA-256 | `528afdc98651bb5d2ade136937f639d6e0d9b1b450181687673330c08a664153` |
| 签名主体 | `CN=Campus Ledger, OU=Student Project, O=Tongji University, L=Shanghai, ST=Shanghai, C=CN` |
| 签名 SHA-256 | `13bcfe7dcd0de97936c42a3d7007dd36bcb16781f439f4e63c12a89d2f2d9e03` |
| 证书 | Let's Encrypt IP 证书，`notAfter 2026-12-14`，certbot 每日 04:20 自动续期 |

### 1.1 一致性核对（分发证据闭环）

| 核对项 | 实测 | 结论 |
| --- | --- | --- |
| 二维码内容 | 用 segno 同参数重生成 SVG，与原文件字节级一致（1536 B） | 一致 |
| 短链跳转 | `GET /download/` → 302 `https://124.71.191.34/download/1.1.1-7/` | 一致 |
| 页面公布 SHA-256 | `528afdc9…4153` | 一致 |
| 服务器实际文件 | `/srv/campus-ledger-downloads/1.1.1-7/` 下 `sha256sum` 实测 `528afdc9…4153` | 一致 |
| 下载可达性 | `GET /download/1.1.1-7/CampusLedger-1.1.1-7.apk` → 200 | 可下载 |
| APK 内 ABI | arm64-v8a / armeabi-v7a / x86 / x86_64 四套（见 §5 已知问题） | 已记录 |

## 2. 生产环境快照（构建后核对）

| 项 | 值 |
| --- | --- |
| 服务 | `campus-ledger-prod` active，启动于 2026-12-07 19:26:43 |
| 运行时配置 | `/etc/campus-ledger-prod/runtime.env` |
| `LEDGER_MUTATIONS_ENABLED` | `1` |
| `LEDGER_INSTALLMENTS_ENABLED` | `1` |
| `AUTH_PHONE_MODE` | `aliyun` |
| 客户端构建期开关 | `AUTH_PHONE_SMS=enabled`、`LEDGER_INSTALLMENTS=enabled`、`AUTH_DIRECT_REGISTRATION` 未设置（见 `dist/release/1.1.1-7/BUILD-INFO.md`） |
| 旧注册入口 | `POST /auth/registration-challenges` → 426 `APP_UPDATE_REQUIRED`（nginx 刻意封锁） |
| 新注册入口 | `POST /auth/phone/registration/challenges` → 400（参数校验），说明请求已进到后端，未被 nginx 拦截 |

## 3. 验收矩阵

图例：**真机** = Xiaomi 14 Pro / Android 16 / HyperOS OS3.0 / 蜂窝；**模拟器** = `cl-accept` AVD 打生产 API；**接口层** = curl + 账号会话验证。

### 3.1 核心业务

| # | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| A1 | 手机号收码注册 | 通过（1.1.1） | 1.1.0(6) 曾 426 阻塞（旧接口被封且包未开 `AUTH_PHONE_SMS`），1.1.1 改调 `/auth/phone/registration/*`，生产实测 400 而非 426；真机注册流程由负责人确认通过 |
| A2 | 手机号登录 | 通过（真机 + 模拟器） | 19:01:10 起 `/users/me`、`/ledger/entries`、`/budgets`、`/engagement/summary` 全部 200 |
| A3 | 手工记账 | 通过（真机 + 模拟器） | 写入后列表与余额刷新正常 |
| A4 | 当日明细 | 通过（真机） | `GET /ledger/entries?from=2026-12-07&to=2026-12-08` 200 |
| A5 | 账目列表（历史月） | 未执行 | 本轮未覆盖 |
| A6 | 月历 | 未执行 | 本轮未覆盖 |
| A7 | 统计 | 未执行 | 本轮未覆盖 |
| A8 | 账目编辑/删除 | 未执行 | 本轮未覆盖 |

### 3.2 第三期新功能

| # | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| B1 | 小禾问答 | 通过（模拟器 + 生产 API） | 问当月支出，回答引用真实账目 ¥7.20；截图 `shot-14-xiaohe.png` |
| B2 | 积分扣减 | 未执行 | 一次提问会真实消耗模型额度，本轮未做对照 |
| B3 | AI 自动分类 | 未执行 | 同上 |
| B4 | 校园 · 赛季 | 接口层通过 | `GET /game/campus` 200：`rulesVersion=campus-v2`、`season=2026-12`、`seasonScore=2`、`coins=200`、`buildings=2`、`citizens=1`、`weather=cloudy` |
| B5 | 校园 · 派工 | 未执行 | 本轮未覆盖 |
| B6 | 校园 · 空楼产币 | 未执行 | 本轮未覆盖 |
| B7 | 校园 · 兑换 | 未执行 | 本轮未覆盖 |
| B8 | 导入 · 微信账单 | 未执行 | 本轮未覆盖 |
| B9 | 每日记账提醒 | 未执行 | 本轮未覆盖 |
| B10 | 公告 | 无法验证 | `GET /announcements/markers` 200 但 `items=[]`，生产当前无公告数据 |
| B11 | 订阅与计划支出 | 接口正常、无数据 | `GET /subscriptions` 200 `items=[]`；`GET /reminders/pending` 200 `groups=[]` |
| 附加 | 分期建账 | 通过（模拟器 + 生产 API） | 12.56 元分 3 期 → 4.20 / 4.18 / 4.18（尾差计首期），账单显示「第 1/3 期」；截图 `shot-05…shot-09` |
| 附加 | 签到 | 接口层通过 | `GET /engagement/summary` 200：`rulesVersion=points-v1`、`tasks=3`、`streakDays=1` |

### 3.3 管理端权限（普通账号）

| # | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| C1 | 普通账号登录管理端 | 通过 | `/admin-console/` → 200 text/html |
| C2 | 越权访问管理接口 | 通过 | `admin/users`、`admin/ai-credentials`、`admin/backups`、`admin/backup-export/capabilities` 全部 403 `ADMIN_REQUIRED` |
| C3 | 管理员对照 | 未执行 | 生产仅一个管理员账号，无口令可用 |

### 3.4 异机下载与安装

| 项 | 结果 |
| --- | --- |
| 扫码 → 下载页 | 通过（Xiaomi 14 Pro / Android 16 / 蜂窝） |
| 页面版本与 SHA-256 | 与服务器实际文件一致 |
| 安装 | 通过，`installerPackageName=com.miui.packageinstaller`，覆盖升级 1.1.0(6) → 1.1.1(7)，无签名冲突（同证书） |
| 启动与冒烟 | 通过：无闪退、版本号 1.1.1、登录、记账、当日明细、校园页、小禾 |
| 逐项数值 | 由负责人决定不再补测，按「通过」记 |

### 3.5 协助同学证据

**按负责人 2026-12-08 决定：本轮不收集，空表归档。**

| 同学 | 机型 | Android | 网络 | 时间 | 收码 | 导入 | 提醒 | 结果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| — | — | — | — | — | — | — | — | — |

> 说明：issue 原文要求收集协助同学的收码、导入、提醒与机型证据；该要求已由负责人明确豁免，
> 后续如需补充，可直接在此表续填，不影响本轮分发结论。

## 4. 已知问题（交 S6 / #164 归档）

| # | 现象 | 影响 | 处理 |
| --- | --- | --- | --- |
| 1 | 安装时系统提示「未知来源 / 安全风险」 | 无功能影响，属非应用商店分发的系统策略 | 下载页已提示放行步骤；技术层面无法消除（权限表干净、v2 签名 RSA 4096、下载站证书有效，均无诱因），彻底消除需上架应用商店 |
| 2 | 找回密码提交后收不到验证码（账号绑定的手机号已核实正确） | 阻断该账号自助改密，不影响登录与记账 | 已排除「账号与手机号不匹配被静默 202」这条路径，方向转为短信通道（阿里云发送记录 / PNVS 投递日志），待查 |
| 3 | APK 内含 4 套 ABI，x86 + x86_64 占 38.7 MB | 真机无用，包体 106 MB，下载与安全扫描耗时偏长 | 建议下一版只保留 arm64-v8a + armeabi-v7a（约 60 MB）；模拟器自测另出包 |

## 5. 结论

- 分发渠道：**允许分发**，短链、二维码、SHA-256、签名与安装证据已闭环。
- 阻塞项：无。1.1.0(6) 的注册 426 阻塞已在 1.1.1(7) 解除（包内开关 + 新接口 + 生产 `LEDGER_INSTALLMENTS_ENABLED=1`）。
- 覆盖范围：核心业务 A1–A4 与分期、小禾、校园数据、管理端越权已验；A5–A8、B2/B3/B5–B9 未在本轮执行。
- 归档去向：本记录随 #168 提交，交 S6（#164）归档。

## 6. 复现命令

```bash
# 二维码指向
curl -sSI https://124.71.191.34/download/ | grep -i location

# 下载与哈希
curl -sS -O https://124.71.191.34/download/1.1.1-7/CampusLedger-1.1.1-7.apk
sha256sum CampusLedger-1.1.1-7.apk

# 验签
apksigner verify --print-certs CampusLedger-1.1.1-7.apk
```

预期：`Location: https://124.71.191.34/download/1.1.1-7/`；SHA-256 为 `528afdc9…4153`；
证书 SHA-256 为 `13bcfe7d…9e03`。
