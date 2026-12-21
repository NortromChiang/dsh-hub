# Linux Plan 的只读 Git 和文件查询

此目录维护 Linux Plan 使用的 Git 查询和普通文件读取组件。UX14 发布包包含三个原生产物，只读 MCP 和适配器调用方式见[上游合并指南](../../docs/codingns4dsh-upstream-integration.md)。这些组件支持 Linux x86_64。Git 查询依赖 `/usr/bin/git`、glibc、`libseccomp.so.2` 及 Git 本身的动态库，文件读取使用 Linux `openat2`。其他平台及无法安装过滤器的环境应保留故障边界。

接口为 `dsh-plan-sandbox ABSOLUTE_CWD status`、`status-short`、`diff`、`show-head` 或 `log COUNT`，COUNT 为 1–100。状态和差异查询范围为工作区及子模块提交指针，Git 索引串行读取。diff 与 show 使用固定参数，并关闭外部 diff、textconv、彩色输出及签名验证。标准输出和标准错误必须是由调用方创建的管道。二进制和 `dsh-plan-preload.so` 必须放在同一目录；调用方负责将工作目录绑定到已授权的会话工作区，并限制输出和墙钟时间。

构建及隔离测试：

```sh
make
TMPDIR=/path/to/isolated/tmp python3 test_sandbox.py
```

首次执行前清空继承环境、额外文件描述符和 capabilities，设置 `no_new_privs`，只以固定参数启动系统 Git。第一层 seccomp 默认拒绝系统调用，只允许受控文件读取、向输出管道和 `/dev/null` 写入以及必需的运行时调用；禁止可写文件打开、网络、创建子进程和其他写入调用。共享且可写的 mmap 也被拒绝。`preload.c` 负责让 Git 对 `/dev/null` 的读写打开使用预先打开的受控描述符，并在 Git 运行前叠加第二层规则拒绝后续 exec；它不负责拦截其他路径的写入。若任一安装步骤失败，进程不应继续执行 Git。

`dsh-plan-cat ABSOLUTE_WORKSPACE RELATIVE_FILE` 提供独立的普通文件读取。它使用 openat2 约束目录和挂载，拒绝跟随软链与非普通文件，整文件上限为 128 KiB；只接受 ext4、overlayfs、tmpfs、xfs、btrfs。调用方必须将工作区绑定到当前会话并限制墙钟时间及输出，在非零退出时丢弃部分输出。测试为 `TMPDIR=/path/to/isolated/tmp python3 test_cat.py`。

此方案只覆盖固定 Git 查询和单文件读取，不执行任意 shell。Git 的 `seccomp` 无法按路径过滤读取；仓库配置和目录仍可能指向 `/proc`、设备或 FIFO，读取特殊文件可能造成副作用或阻塞。文件读取可能更新 atime；文件系统白名单也无法证明所有底层存储实现的读取没有外部副作用。不能将当前测试解释为系统范围内的严格只读证明。跨架构、其他 glibc/Git 版本、恶意仓库和资源限制需要独立审查与实测。


UX19 支持 `dsh-plan-cat ABSOLUTE_WORKSPACE RELATIVE_FILE FIRST LAST`。Plan 工具把 `sed -n '1,120p' 文件` 解析为行号参数，不启动 shell 或 sed。行号从 1 开始，一次最多 512 行，源文件最多 16 MiB。输出总上限仍为 128 KiB，失败时上层丢弃部分结果。

当 `.agents/skills` 和 `.agents/instructions` 分别直接指向 `../.github/skills` 和 `../.github/instructions` 时，文件读取器在同一个根目录描述符下重新检查固定的 `.github` 路径。它不将链接内容用作路径，也不放开任意符号链接、跨挂载或父目录访问。没有这些链接的项目仍按原路径检查。
