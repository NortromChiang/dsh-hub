# Codingns4DSH 的可复现构建

本目录基于 [Codingns4DSH 上游](https://github.com/jingyi0605/Codingns4DSH) 的 GPL-3.0-or-later 分支，保留 [许可证](LICENSE) 和 [第三方说明](THIRD_PARTY_NOTICES)。DSH Hub 当前导入基线是已验收的 `0.2.3-beta.10.ux.29`，含订阅、原生会话、Plan 和工作流单会话选模改动。随包发布的 README 和 profile 说明保留历史原文，仓库实际支持范围及部署方式以 Hub 根目录为准。

| 项目 | 核对值 |
| --- | --- |
| 本地修改所基于的上游检出 | `2dc3e6d996953ec6b4f63626f16fac5b3958ea8a` |
| 导入时的冻结源码 SHA-256 | `6065ebe697d00ab1cd05f6a785f1d6b02d2f3c6f53a43362e9b05e893a2a27db` |
| 验收包 SHA-256 | `7673fb2786e7c3d3ea1c5c40299d0b5752a52cb755bc347d87deb9cbbe53e076` |
| 本次验证工具链 | macOS arm64、Python 3.9.6、Node 24.22.3、pnpm 10.7.1、TypeScript 5.9.3、tsdown 0.22.14 |

导入范围包括 TypeScript、构建工具、依赖锁、Linux 远端 Plan 辅件的 C 源码、随包图标和必要文档。测试采用合成的账号、网络地址、目录及会话样本。旧仓库、原始截图、私有调试记录、编译归档与第三方安装目录均不进入 Git。

## 从仓库根目录构建

将 `OUT` 指向仓库源码之外的输出目录，`SANDBOX` 指向已核准的 Linux 辅件所在目录。按锁文件恢复依赖并禁用依赖安装脚本。

```sh
python3 -B scripts/build-codingns.py "$OUT" --sandbox-dir "$SANDBOX"
```

离线构建可追加 `--store-dir "$STORE"` 使用预填充的 pnpm store，或追加 `--node-modules "$MODULES"` 使用受信任的已安装依赖副本。两种方式都检查锁文件。构建器在临时目录恢复固定的相对路径，重新运行 tsc 和 tsdown，按 [文件顺序表](package-order.txt) 从普通文件生成 TGZ。仅在客户端主体与基线完全一致时沿用旧缓存标记。版本号保持 UX29 时，整包摘要必须逐字节相符。更改运行代码时需更新版本，并复核文件顺序表和依赖锁。

## Linux 辅件

Mac 打包需要既有远端执行环境的三个 ELF 文件。可在匹配的受控 Linux x86-64 工具链中按 [Makefile](dsh-hub-plan-sandbox/Makefile) 编译 `dsh-plan-cat`、`dsh-plan-sandbox` 和 `dsh-plan-preload.so`，将产物放入私有输入目录。也可用 `--reference "$APPROVED_TGZ"` 替代 `--sandbox-dir`，仅从本机留存的核准包读取这三项。参考包、C 源码和三个 ELF 文件均核对摘要。摘要不符时必须重新审查和验收，不会自动更换来源或修改日常环境。
