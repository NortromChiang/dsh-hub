# 离线重建 DSH Hub 的八个安装包

开发分支可以独立构建并比对两次输出。[发布清单](../release/manifest.json)和[摘要表](../release/SHA256SUMS)记录上次验收的安装包。以下命令从仓库根目录执行，无需个人配置、订阅账号或远端连接。准备好本地输入后，构建和验证均可离线进行。

## 确认源码和工具

在已验证的 Apple silicon Mac 上使用 [toolchain.json](../requirements/toolchain.json) 对应的 Node 和 npm。Python 需 3.9 或更高版本。缺少 `tomllib` 时，需可用的 `tomli` 或含该模块的 pip。逐条执行，失败时先检查差异。

```sh
umask 077
mkdir -p ../_tmp
export TMPDIR="$(cd ../_tmp && pwd -P)" PYTHONDONTWRITEBYTECODE=1
git status --short
python3 --version
node --version
npm --version
cat requirements/toolchain.json
```

## 准备两个输入目录

| 变量 | 本地内容 | 核对方法 |
| --- | --- | --- |
| `MODULES` | 用 pnpm 10.7.1 按 [Codingns4DSH 依赖锁](../source/plugins/codingns4dsh/pnpm-lock.yaml)恢复的可信 `node_modules` 目录 | [构建器](../scripts/build-codingns.py)核对源码锁和 `.pnpm/lock.yaml`。也可用预填充的 pnpm store，见下文。 |
| `SANDBOX` | 同一目录下的 `dsh-plan-cat`、`dsh-plan-sandbox`、`dsh-plan-preload.so` 三个 Linux x86-64 文件 | [Makefile 与 C 源码](../source/plugins/codingns4dsh/dsh-hub-plan-sandbox/)供匹配的 Linux 工具链编译。构建器逐项核对源文件和三个编译产物的 SHA-256。 |

两个变量都指向仓库外的绝对路径。依赖树和 Linux 编译产物均需另行准备。使用一份已有的可信依赖树时还要核对其来源，锁文件摘要只覆盖锁文件本身。编译工具链不同可能产生不同的 ELF 字节，摘要不符时应检查输入并重新审查。

如果已有可信的离线 pnpm store（`STORE`），可以单独还原 `MODULES`。先确认 `pnpm --version` 为 `10.7.1`，再从仓库根目录运行下列命令。

```sh
deps="$(mktemp -d "$TMPDIR/hub-deps.XXXXXXXX")"
src="$PWD/source/plugins/codingns4dsh"
cp "$src/.npmrc" "$src/package.json" "$src/pnpm-lock.yaml" "$deps/"
(cd "$deps" && pnpm install --ignore-scripts --frozen-lockfile --offline --store-dir "$STORE")
export MODULES="$deps/node_modules"
```

[单独构建 Codingns4DSH](../source/plugins/codingns4dsh/BUILD.md) 时，`build-codingns.py --reference` 只接受固定的 UX29 参考包，从中取出并验证上述三项。下方的整套构建命令直接读取 `SANDBOX`。

## 验证开发分支

公开历史中的源码、样例和路径已做脱敏。使用相同的锁定输入在两个空目录中构建，比较输出。此过程只在指定临时目录生成文件，保留已安装版本和发布清单。

```sh
work="$(mktemp -d "$TMPDIR/hub-compare.XXXXXXXX")"
for pass in one two; do
  python3 -B scripts/build.py "$work/$pass" --node-modules "$MODULES" --sandbox-dir "$SANDBOX" || exit 1
  (cd "$work/$pass" && shasum -a 256 -c SHA256SUMS) || exit 1
done
diff -qr "$work/one" "$work/two"
python3 -B scripts/privacy.py files "$work/one"/*.tgz
```

## 核对已发布版本

以下步骤仅适用于保留原始构建提交的发布检出。公开副本的历史已改写，遇到无法解析的提交或摘要差异时，请停在开发分支验证步骤。保留正式校验规则和已有的发布记录。

```sh
source_commit="$(node -p "require('./release/manifest.json').sourceCommit")"
git rev-parse --verify "$source_commit^{commit}"
git diff --exit-code "$source_commit" -- source/plugins requirements/guest.json
```

`sourceCommit` 指向用于打包的源码提交。发布清单和验收记录可以在后续提交中更新，所以保留当前发布检出，核对插件目录与 Guest 版本文件是否一致。

```sh
out="$(mktemp -d "$TMPDIR/hub-build.XXXXXXXX")/out"
python3 -B scripts/build.py "$out" --node-modules "$MODULES" --sandbox-dir "$SANDBOX" --verify
cmp release/SHA256SUMS "$out/SHA256SUMS"
(cd "$out" && shasum -a 256 -c SHA256SUMS)
python3 -B scripts/privacy.py files "$out"/*.tgz
```

使用预填充的 pnpm store 时，把 `--node-modules "$MODULES"` 换成 `--store-dir "$STORE"`。构建器通过 pnpm 离线安装，固定锁文件并禁用依赖安装脚本。每次重试都使用新的输出目录。

`--verify` 比较 Host、两端插件成员、文件名、版本和摘要。应得到八个不同的 TGZ，逐包校验均为 `OK`。Mac 和 Linux 各用五个包，其中 Codingns4DSH 和 Workflows 两端共用。输出目录的 `manifest.json` 只含 `host` 和 `profiles`，仓内清单另有 `sourceCommit`。核查第三方代码和图标时，按[第三方说明](../THIRD_PARTY_NOTICES.md)对照实包和源码。

## 已发布版本的可选本地回归

仅在独立检出中执行以下步骤。[promote.py](../scripts/promote.py) 将已核对的八个包恢复到 Git 忽略的 `release/latest/`，不会切换运行中的插件。若该目录含有其他版本或未知文件，保留原目录并换用干净检出。

```sh
python3 -B scripts/promote.py "$out"
python3 -B scripts/check_hub.py --tests
python3 -B scripts/dsh_guard/search_fleet.py --offline
```

默认离线检查在缺少浏览器环境时会跳过部分界面测试。要单独检查字号、项目树、远端页面、历史和用量面板，设置 `WORKFLOW_PLAYWRIGHT` 为已安装的 `playwright-core/index.mjs` 绝对路径（验证版本 1.56.1），设置 `WORKFLOW_CHROME` 为 Chrome 可执行文件路径。测试使用本地页面和合成数据。检查结果中的跳过数应为零。

```sh
export DSH_CODINGNS_MODULES="$MODULES"
export WORKFLOW_PLAYWRIGHT WORKFLOW_CHROME
node --test tests/typography.test.mjs \
  source/plugins/history-catalog/tests/fonts.test.mjs \
  source/plugins/usage-ledger/tests/fonts.test.mjs
```

这组检查覆盖离线包和测试样本。实机加载、权限与跨主机行为按[验收与回退手册](../scripts/dsh_guard/README.md)另行核验。公开导出前按[贡献指南](../CONTRIBUTING.md)审查提交历史、导出内容和分发范围。
