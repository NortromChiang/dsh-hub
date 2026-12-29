# 把自己的项目接入 DSH Hub

本页对应 `develop` 的第一阶段源码。可以在 Mac 上登记一个或多个已有工作区，按需连接已有 Linux Web Host。图形化添加项目、自动安装 Host 留待后续阶段。当前安装包的版本号、发布记录仍代表上次实装，新功能需要从本分支[独立构建](reproducible-build.md)。

## 先选配置

| 需要的环境 | 从哪里开始 |
| --- | --- |
| 一个本地目录，仅使用 DSH | [最小配置](../config/local.example.toml) |
| 多个本地目录 | 每个工作区增加一段 `[[projects]]`，都使用 `host = "local"` |
| 本机加远端，或同一台机器上的多个项目 | [混合配置](../config/projects.example.toml)中两个远端项目共用一个 Host |
| Mac 只管理远端项目 | 从混合示例移除本地项目，桌面的 `providers` 设为空表，保留远端登记 |
| 已有 v1 环境 | 保留原文件和原映射。旧格式的[示例](../config/dsh.example.toml)仍适用 |

先把项目作为工作区在所属 DSH 中打开，使用已有的工作区 UUID 和唯一真实根目录。可以从所属 DSH 数据目录的 `storages/workspace.json` 只读核对 `tables.workspaces` 的键。新版存储还需按 `defaultEnvironmentId` 查找 `tables.environments` 中唯一的目录资源。示例 UUID 不能代替真实登记。迁移工作区时不要改写会话数据库。

以下命令在仓库根运行。准备一个仅本人可读的私有文件，已存在时保留它。

```sh
umask 077
mkdir -p ../_tmp
export TMPDIR="$(cd ../_tmp && pwd -P)" PYTHONDONTWRITEBYTECODE=1
( set -C && cat config/local.example.toml > dsh.local.toml )
```

编辑自己的 `dsh.local.toml`。每个项目使用稳定的 `id`，所属端用 `host` 指明。目录可以含空格。本机允许 `~/`，远端使用 Linux 绝对路径。主机 ID、显示名、项目 ID 和状态目录名采用 1 至 120 个字母、数字、点、下划线或短横线，以字母或数字开头。工作区、项目 ID 和目录在所属 Host 内唯一。主机 ID 保持稳定，重排或改名只调整顺序和 `label`。更换为无关机器时分配新 ID。

```sh
python3 -B scripts/hub_config.py
python3 -B scripts/hub_config.py labels
```

第一条只校验声明，不连接 SSH。第二条按连接编号显示名称。对仓外配置可追加 `--config <私有文件>` 做离线检查。正式的脚本入口从仓库根读取 `dsh.local.toml`。

## 准备首次接入

```sh
python3 -B scripts/prepare_projects.py --output "$TMPDIR/project-proposal"
```

命令只在**新的私有目录**生成供核对的配置。不会安装插件、连接远端或改动原有数据。重复运行时使用新目录。若启用本机订阅，请同时提供 `--sources <私有来源文件>`。已有安装应使用后文的校验命令，避免把首次安装的精简配置覆盖到已有目录。

| 生成文件 | 用途 |
| --- | --- |
| `desktop-projects/installation.json` | 指定安装入口的工程根，默认关闭远端自动拉起 |
| `desktop-projects/catalog/config.json` | 本机历史目录和启用的订阅来源 |
| `desktop-projects/hub-runtime.json` | 项目树的工作区与主机绑定，不含 SSH 地址和密钥路径 |
| `desktop-projects/ledger/` | 私有用量目录 |
| `remote-projects.json` | 供核对远端目录的项目列表。保留在本机，不整份发给远端 |

首次在**空的隔离 DSH 数据目录**中验收时，保留该目录原有的工作区数据，只在尚无 `desktop-projects` 时放入生成的同名目录。文件权限为 0600，目录为 0700。该配置需要匹配的 Desktop、历史目录等插件源码构建。纯本地项目树无需远端脚本。远端入口和用量入口分别使用[对应入口模板](../scripts/entrypoints/)，按相对位置放在仓库上一级的 `scripts/` 中。保持仓库目录名 `dsh-hub`，工具目录为其上一级的 `_tmp/dsh-runtime/`。已有安装不覆盖，先核对所有者和路径。

### 可选订阅

每个端单独设定 `providers`，可使用 Codex、AGY、两者或都不启用。未指定的订阅默认停用。

| 值 | 来源和网络要求 |
| --- | --- |
| `disabled` | 不配置该种来源，不探测 CLI、不读取额度 |
| `direct` | 配一条同种来源，省略 `proxy`，子进程清除继承的通用代理 |
| `proxy` | 配一条同种来源，指定独立 HTTP 回环代理。两个订阅同时使用代理时地址须不同 |

例如，混合示例中的 Mac 只启用 Codex 直连。为 `--sources` 准备 0600 的 JSON，填入本人已有的 CLI、工作目录和已登录的 Codex 数据目录。AGY 的 `kind` 为 `agy`，省略 `codexHome`。代理模式再加 `proxy` 字段，如 `http://127.0.0.1:18101`。不填写账号、令牌或密钥内容。

```json
{
  "sources": [
    {"id":"main","kind":"codex","command":"/opt/tools/codex","cwd":"/workspace/atlas","codexHome":"/workspace/cli-data"}
  ]
}
```

### 已有远端

每个 Web Host 登记一次。主机的 `ssh` 表为地址或 SSH 别名、用户、SSH 端口及本人私钥的文件引用。使用已核对的 SSH 主机密钥，连接要求非交互认证。外层 `port` 是该 Web Host 的回环端口，独立窗口的本机转发也使用该端口，不得与其他登记重复。远端订阅使用代理时，在 `proxy_ports` 里填写已就绪的远端回环监听端口，与该端来源的 `http://127.0.0.1:<端口>` 对应。脚本不会创建订阅反向代理。

远端已有运行目录为 `~/.local/state/<state>`。要求目录归登录用户、权限 0700，`stage-id` 记录稳定 Host ID。核对 Web profile、Guest、历史目录、账本、工作区和 `catalog/config.json`。`catalog_id` 默认为 Host ID，应与远端历史目录的 `hostId` 完全相符且全局唯一。按生成的核对表逐项核对 `projectId`、`workspaceId` 和 `roots`。同一端的多个主项目共用一个连接。没有可用 Web Host 时，先用本地配置，不要为凑数量创建虚假远端。

## 核对已安装的配置

```sh
python3 -B scripts/project_runtime.py
python3 -B scripts/project_runtime.py --output "$TMPDIR/new-hub-runtime.json"
```

只读检查当前安装、目录和本机工作区后，第二条额外生成一份新的映射，不覆盖旧文件。离线校验无法证明远端连通。检查通过后，仍需在隔离环境核对实际 Host 身份与会话。日常安装的更新按[升级与回退手册](../scripts/dsh_guard/README.md)安排。

v1 保持原工程根、首个试点、外部登记、双代理和工作区绑定。v2 按稳定身份隔离浏览器缓存，不复用 v1 的窗口缓存。当前协议支持最多 999 个远端编号，私有文件仍受大小限制。历史验收中的两本地、六远端是实测规模。更多数量的验证采用模拟 Host。

[登记结构和后续接入设计](design/project-registry.md)
