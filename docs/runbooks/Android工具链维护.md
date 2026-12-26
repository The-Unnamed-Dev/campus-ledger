# Android 工具链维护手册

适用对象：`app:verify` 与 `app:toolchain-cold` 的归档准备链路（`ci/install-android-toolchain.sh` 与 `ci/android-toolchain.lock`）。决策背景见 [issue #120](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/120)。

JDK 优先从 Adoptium 的 GitHub Releases 下载，SDK/NDK 优先从 Google 下载。国内镜像作为备用源，可能在版本轮换时移除旧包。所有源必须提供与锁文件 SHA-256 一致的归档。

## 1. 识别症状

| 现象 | 含义 |
|------|------|
| `app:verify` 提示 `无法取得匹配 SHA-256 的归档`，日志有 HTTP 404 | 检查官方源和镜像是否还有锁定的版本，见第 2 节 |
| `app:verify` 在 `归档命中` 后才出错 | 不是源的问题，看其他阶段 |
| 冷启动 20 分钟以上仍失败，日志有 `curl: (28) ... timed out` | 源可下载但太慢，换源或缩短重试，见第 5 节 |
| 只有 PR 失败、`main` 正常 | 检查 PR 是否更新了锁文件，并核对缓存可见范围，见第 4 节 |

关键区分：**缓存命中会掩盖断源**。源失效时常规门禁仍可能是绿的，直到某次缓存失效才集中爆发。所以看到"突然一片红"时，先查看 Actions 的缓存命中日志和归档下载记录。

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

脚本做四件事：取镜像上最新的 JDK 17 归档名 → 依次探测官方源和备用镜像并下载 → 算 SHA-256 → 改写锁里的 `archive jdk` 与 `tree jdk` 两行。

必须在 Linux（或上面的容器）里跑：`tree jdk` 是解包后的整树哈希，依赖 GNU tar 的参数行为，在 Windows 上算出来的值 CI 不认。

跑完检查：

```bash
git diff -- ci/android-toolchain.lock
npm run test:tooling
```

提交时把 `git diff` 的内容写进 PR 自测说明——版本号、SHA、整树基线三者要一起变，只变其中一两个就是错的。

## 4. 缓存规则

[GitHub Actions 工作流](../../.github/workflows/ci.yml)分别缓存 npm 下载、Gradle 模块依赖和 Android 原始归档。解压目录、`node_modules` 和签名密钥不得加入缓存。

- 归档键为 `android-archives-` 加 `ci/android-toolchain.lock` 的内容哈希。版本变化时自动换键。每次取用前重新校验 SHA-256。
- Gradle 发行包由 wrapper 的 `distributionSha256Sum` 校验。单独升级 wrapper 时保留 SDK/NDK 缓存，安装脚本按需补下载新的 Gradle ZIP。
- 按 [GitHub Actions 缓存访问规则](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache)，PR 可以读取目标分支的缓存。在 PR 合并引用下生成的新缓存仅供该 PR 重跑，主干及其他 PR 不能依赖它。

## 5. 验证冷启动

源或锁文件有变动，或者距离上次验证超过一个月时，在 **Actions → CI → Run workflow** 选择待验证分支和 `toolchain-cold`。也可以执行以下命令，将 `main` 换成待验证分支。

```bash
gh workflow run ci.yml --ref main -f mode=toolchain-cold
```

`app:toolchain-cold` 从纯 Node 容器开始，不读缓存和预装镜像，只准备工具链。日志中应能逐项看到归档下载及最终的「构建环境就绪」。出现「下载或校验失败」时检查是否由备用源接替。失败时从 `android-reports` 下载 `.disk-report.txt` 核对磁盘空间与 inode。

## 6. 加一个新镜像

1. 确认该镜像提供**同名同字节**的文件（文件名必须与锁里一致，否则解析阶段就会拒绝）。
2. 在锁的对应行用 `|` 追加 URL，位置就是回退顺序。内容不一致不会被误用：`ensure_archive` 对每个源都校验 SHA-256，不匹配就换下一个。
3. 跑 `--check` 确认可达，再跑一次第 5 节的冷启动。
4. 只在镜像确实更快或更稳时才放在首位；放首位但内容不符会让每次冷启动都白下一次。

## 7. 不要做的事

- 不要手工改 SHA 或 `tree jdk`。手抄 64 位十六进制出错是这类问题最常见的次生故障，用第 3 节的脚本。
- 不要把 `curl` 的 `--max-time` 当成解决方案。超时说明源太慢，换源或加分片重试才是办法；把超时调到比 job timeout 还长只会让失败来得更晚。
- 不要在源已经不可用时"先合并再说"。`main` 必须可构建（根 `AGENTS.md` §7），靠缓存撑着的绿是假绿。
