# Android 工具链维护手册

适用对象：`app:verify` 与 `app:toolchain-cold` 的归档准备链路（`ci/install-android-toolchain.sh` 与 `ci/android-toolchain.lock`）。决策背景见 [issue #120](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/120)。

国内镜像站只保留各发行线的最新构建。Adoptium 一发新版，旧包就从 TUNA / NJU 的目录里消失，锁文件里的 URL 随即 404。这不是故障，是这类镜像的固有行为；本手册把它当作常规运维处理。

## 1. 识别症状

| 现象 | 含义 |
|------|------|
| `app:verify` 在 5~7 秒内失败，日志有 `curl: (22) ... 404` | 锁里的源被轮换掉了，见第 2 节 |
| `app:verify` 在 5~7 秒内失败，但日志是 `归档命中` 后才出错 | 不是源的问题，看其他阶段 |
| 冷启动 20 分钟以上仍失败，日志有 `curl: (28) ... timed out` | 源可下载但太慢，换源或缩短重试，见第 5 节 |
| 只有 MR 失败、`main` 正常 | 检查缓存键是否被改回带分支名/MR 编号，见第 4 节 |

关键区分：**缓存命中会掩盖断源**。源失效时常规门禁仍可能是绿的，直到某次缓存失效才集中爆发。所以看到"突然一片红"时，先确认最近的缓存是否被清过（Runner 宿主机磁盘清理会连带删掉缓存）。

## 2. 先探测，再修

```bash
# 逐个检查锁内每个归档的每个源；只要每个归档还有一个源可用就通过
docker run --rm -v "$PWD:/w" -w /w node:22.23.4-bookworm bash ci/refresh-toolchain-lock.sh --check
```

输出会列出每个源的 `可下载` / `不可用`。只坏一个源不影响构建（会自动回退），只是少了一层保险；修复仍然建议做，因为下一轮轮换就会轮到另一个。

## 3. 刷新 JDK

```bash
docker run --rm -v "$PWD:/w" -w /w node:22.23.4-bookworm bash ci/refresh-toolchain-lock.sh
```

脚本做四件事：取镜像上最新的 JDK 17 归档名 → 在 `JDK_MIRRORS` 里挑可用的源并下载 → 算 SHA-256 → 改写锁里的 `archive jdk` 与 `tree jdk` 两行。

必须在 Linux（或上面的容器）里跑：`tree jdk` 是解包后的整树哈希，依赖 GNU tar 的参数行为，在 Windows 上算出来的值 CI 不认。

跑完检查：

```bash
git diff -- ci/android-toolchain.lock
npm run test:tooling
```

提交时把 `git diff` 的内容写进 MR 自测说明——版本号、SHA、整树基线三者要一起变，只变其中一两个就是错的。

## 4. 缓存规则（不要随手改回去）

`.gitlab-ci.yml` 里归档缓存的键只有 `ci/android-toolchain.lock`：

- **不带分支名、不带 MR 编号。** 带上之后每个 MR 都会有一条独立键，等于每次评审都重新下载全套 SDK/NDK（1.4GB）。去掉之后所有非保护分支共用一个桶，第一个跑通的分支把缓存种下。
- **不带 `gradle-wrapper.properties`。** Gradle 发行包也在同一个缓存目录里，但它的版本变化只需要补下那一个 zip（约 130MB），不该让整个归档桶失效。
- **platform 会把缓存按 protected / non_protected 分成两个桶。** `main` 的缓存 MR 读不到，反之亦然。这是平台行为，配置改不了；所以 `main` 侧永远要能自己冷启动一次，第 5 节就是干这个的。
- **缓存是 Runner 本地盘。** 多台 Runner 各存一份，每台都要冷一次。这也是为什么冷启动必须真的能用，而不是指望缓存。

改了键前缀（例如 `android-archives-v2` → `v3`）等于整体作废一次缓存，只在校验逻辑变了、旧缓存不可信时才这么做。

## 5. 验证冷启动

源有变动、锁有改动、或者距离上次验证超过一个月，手动触发一次 `app:toolchain-cold`：

> CI/CD → Pipelines → 选一条流水线 → `app:toolchain-cold` 右侧的 ▶

该作业不读缓存、不参与常规流水线、不阻塞合并，只跑工具链准备。日志里应看到每个归档的 `下载归档：xxx（主机名）`，且没有 `下载或校验失败`。失败时作业带 `.disk-report.txt` 产物，可直接看空间与 inode。

## 6. 加一个新镜像

1. 确认该镜像提供**同名同字节**的文件（文件名必须与锁里一致，否则解析阶段就会拒绝）。
2. 在锁的对应行用 `|` 追加 URL，位置就是回退顺序。内容不一致不会被误用：`ensure_archive` 对每个源都校验 SHA-256，不匹配就换下一个。
3. 跑 `--check` 确认可达，再跑一次第 5 节的冷启动。
4. 只在镜像确实更快或更稳时才放在首位；放首位但内容不符会让每次冷启动都白下一次。

## 7. 不要做的事

- 不要手工改 SHA 或 `tree jdk`。手抄 64 位十六进制出错是这类问题最常见的次生故障，用第 3 节的脚本。
- 不要把 `curl` 的 `--max-time` 当成解决方案。超时说明源太慢，换源或加分片重试才是办法；把超时调到比 job timeout 还长只会让失败来得更晚。
- 不要在源已经不可用时"先合并再说"。`main` 必须可构建（根 `AGENTS.md` §7），靠缓存撑着的绿是假绿。
