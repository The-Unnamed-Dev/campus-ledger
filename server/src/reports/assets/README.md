# 打包字体来源与授权

本目录的字体随服务端构建产物分发，供 PDF 统计报表（#79）使用。运行时不读取系统字体，也不访问外网。

| 项 | 值 |
|---|---|
| 文件 | `NotoSansSC-Regular.otf` |
| 字体 | Noto Sans SC Regular |
| 上游 | [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) · `Sans/SubsetOTF/SC/NotoSansSC-Regular.otf` |
| 上游提交 | `165c01b46ea533872e002e0785ff17e44f6d97d8` |
| SHA-256 | `faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9` |
| 大小 | 8,331,336 字节 |
| 授权 | SIL Open Font License 1.1，见同目录 `OFL.txt` |

## 授权要点

- OFL 1.1 允许随应用打包、嵌入与再分发，允许商业使用，允许嵌入生成的文档。
- 字体保留字体名（Reserved Font Name）为 `Source`（见 `name` 表 nameID 0）。本项目**未修改**字体文件，仅原样打包，因此可以继续使用原字体名；若将来需要裁剪或修改字形，必须改用不包含保留名称的新名称并随附修改说明。
- 许可证文件 `OFL.txt` 与字体同目录随构建分发（`nest-cli.json` 的 `reports/assets/*`），满足 OFL 对随附许可证的要求。

## 覆盖范围与失败语义

- 字体覆盖 CJK 基本区、CJK 扩展 A、全角标点、常用符号与拉丁字母，足以渲染分类名称与金额文本。
- 渲染前逐字符检查覆盖范围。字体未覆盖的字符（例如 emoji 或 CJK 扩展 B）使导出返回 `503`，不输出缺字方框或替换字符。
- 字体文件缺失或损坏时导出返回 `503`，不降级到系统字体。

## 更新流程

替换字体时：更新本文件的版本、提交、SHA-256 与大小；确认新字体的授权仍允许随应用分发；重新执行 `preflight:server` 与完整 `preflight`，并用实际 PDF 阅读器与文本提取核对中文显示与检索。
