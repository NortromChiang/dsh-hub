# Codingns4DSH Profile

此目录记录 `0.2.3-beta.10.ux.35` 的版本与 Bundle 声明。实际试点使用由官方 DSH 创建的独立 profile，通过插件管理器添加本地 tarball。

```bash
dsh plugin --profile desktop add /absolute/path/jingyi0605-codingns4dsh-0.2.3-beta.10.ux.35.tgz
```

Profile 安装前会读取当前 DSH 运行时版本；低于最低支持版本时安装失败，高于最新验证版本时只告警。
探测顺序与「能否阻断」的对应关系如下：

| 优先级 | 来源 | 是否阻断 |
| --- | --- | --- |
| 1 | `DSH_RUNTIME_VERSION` / `DSH_VERSION`（宿主注入） | 是 |
| 2 | Desktop Runtime 根（`app.asar` 内真实加载的 `@deepseek-ai/dsh`） | 是 |
| 3 | Profile 目录内可解析到的 `@deepseek-ai/dsh` | 是 |
| 4 | `PATH` 上的 `dsh --version` | 否，只告警 |

第 4 项不阻断是刻意的：桌面宿主经 `scrubbedParentEnv()` 派生 pnpm 子进程时会剥离全部
`DSH_*` 变量，命令行启动脚本也可能用绝对路径调用 0.2.x 启动器、同时把旧版 `dsh` 留在
`PATH` 上。`PATH` 上的 `dsh` 只能证明机器上装了某个 DSH，不能证明它就是本次安装所使用的
运行时，因此它只用于提示；否则会把正常安装误判为不兼容。

启动时 Host、Client 和 Bootstrap 还会再次校验最低版本；新版本会告警，但仍然启用插件。
