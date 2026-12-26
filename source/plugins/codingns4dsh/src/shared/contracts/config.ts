import type { FeatureDescriptor } from './feature.js'
import type { CodingNsCliSessionRecord, CodingNsNativeApprovalMode } from './cli-adapter.js'
import { isDshVersionAtLeast } from './version.js'
import { DEFAULT_SESSION_TRANSLATION_SETTINGS, type SessionTranslationSettings } from './session-translation.js'
import { DEFAULT_GIT_MANAGEMENT_SETTINGS, type GitManagementSettings } from './git.js'

/** 适配器最近一次使用的模型、思考强度与服务档位。 */
export interface CodingNsCliAdapterPreference {
  readonly modelId?: string | undefined
  readonly effortId?: string | undefined
  /** Provider 服务档位（例如 Codex 官方订阅的 Fast）；`default` 表示标准速度。 */
  readonly serviceTierId?: string | undefined
  /** 新建会话模型选择器中的“翻译对话”开关，按 Agent 隔离记忆。 */
  readonly nativeApprovalMode?: CodingNsNativeApprovalMode | undefined
  readonly translationEnabled?: boolean | undefined
}

/** Codingns4DSH 在 DSH 设置文档中持久化的用户选项。 */
export interface CodingNsSettings {
  /** Control API 地址不是秘密，可以由 Web 设置页保存到 Host 设置。 */
  controlBaseUrl: string
  /** Control API 地址候选列表；列表本身不包含任何凭据。 */
  controlBaseUrls: string[]
  /** 局域网访问 DSH 的唯一监听映射及启动策略。 */
  lanAccessDsh: LanAccessDshSettings
  /** 插件 Sidebar 终端的默认 profile 与受控外观设置。 */
  terminalEnhancement: TerminalEnhancementSettings
  /** 原生工作区会话行的浏览器端增强选项。 */
  workspaceSessionEnhancement: WorkspaceSessionEnhancementSettings
  /** DSH 文件管理侧栏的独立增强选项。 */
  fileManagement: FileManagementSettings
  /** 用量查询设置：超时控制单次网络查询，间隔控制自动刷新。 */
  subscriptionUsage: SubscriptionUsageSettings
  /** 订阅用量页面的显示选项；存在 Host，刷新页面或换设备后都保持一致。 */
  subscriptionReports?: SubscriptionReportSettings
  /**
   * 功能模块启用意图：模块名 -> 是否启用。
   *
   * 缺省时回落到模块自己声明的 enabledByDefault，因此设置结构不随模块数量变化。
  */
  modules: Record<string, boolean>
  /** 外部 Agent 启用意图：适配器 id -> 是否启用；缺省时所有已注册 Agent 启用。 */
  agentAdapters?: Record<string, boolean>
  zcodeInstallDirectory?: string
  /** Host 侧外部 Agent 会话索引；不含凭据和原始消息。 */
  cliSessions?: CodingNsCliSessionRecord[]
  /** 适配器级最近选择；新建会话时作为默认模型和思考强度。 */
  agentAdapterPreferences?: Record<string, CodingNsCliAdapterPreference>
  /** 外部 CLI 子代理托管：把外部 Agent 自己的子代理调用转为 DSH 原生可续子会话。 */
  subagentBridge?: SubagentBridgeSettings
  /** 外部 Agent 会话输入与输出的翻译设置。 */
  sessionTranslation?: SessionTranslationSettings
  /** Bounds for the host-side resident DSH session-handle safety net. */
  sessionHandleEviction: SessionHandleEvictionSettings
  /** Commit message generation preferences, independent of translation settings. */
  gitManagement?: GitManagementSettings
}

/** 外部 CLI 子代理托管设置；关闭时所有驱动保持原样。 */
export interface SubagentBridgeSettings {
  enabled: boolean
  /**
   * 同一父会话可同时保留的托管子代理数。
   *
   * 外部 CLI（如 Command Code）会在一批里并发开出远超上限的子代理调用；超限
   * 调用过去直接失败并静默回退到 CLI 内建子代理，父会话与界面都看不出差异。
   * 与 DSH 自身的 `maxActiveSubagents`（缺省 8）保持同一量级，并允许用户按机器
   * 负载调整。
   */
  maxConcurrentSubagents: number
}

/** 并发子代理数上限：下限 1 保证至少能派发，上限避免一次性压垮本机。 */
export const SUBAGENT_BRIDGE_MAX_CONCURRENT_LIMITS = { min: 1, max: 32 } as const

export const DEFAULT_SUBAGENT_BRIDGE_SETTINGS: SubagentBridgeSettings = {
  enabled: false,
  maxConcurrentSubagents: 8,
}

/** Host-side bounds for resident DSH JSONL session handles. */
export interface SessionHandleEvictionSettings {
  enabled: boolean
  idleTtlMs: number
  maxOpenHandles: number
}

export const SESSION_HANDLE_EVICTION_IDLE_TTL_MS_LIMITS = { min: 1_000, max: 86_400_000 } as const
export const SESSION_HANDLE_EVICTION_MAX_OPEN_HANDLES_LIMITS = { min: 1, max: 1_024 } as const
export const DEFAULT_SESSION_HANDLE_EVICTION_SETTINGS: SessionHandleEvictionSettings = {
  enabled: true,
  idleTtlMs: 600_000,
  maxOpenHandles: 32,
}

/** 归一化子代理托管设置：只有显式 true 才算开启；并发数按上下限收敛。 */
export function normalizeSubagentBridgeSettings(value: unknown): SubagentBridgeSettings {
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return {
    enabled: record.enabled === true,
    maxConcurrentSubagents: clampSettingsInteger(
      record.maxConcurrentSubagents,
      SUBAGENT_BRIDGE_MAX_CONCURRENT_LIMITS,
      DEFAULT_SUBAGENT_BRIDGE_SETTINGS.maxConcurrentSubagents,
    ),
  }
}

/** 用量查询设置：超时控制单次网络查询，间隔控制自动刷新。 */
export interface SubscriptionUsageSettings {
  /** 单次用量查询的网络超时（秒）。 */
  timeoutSecs: number
  /** 自动查询间隔（分钟）；0 表示不自动查询。 */
  refreshIntervalMins: number
}

export const DEFAULT_SUBSCRIPTION_USAGE_SETTINGS: SubscriptionUsageSettings = { timeoutSecs: 10, refreshIntervalMins: 5 }
export const SUBSCRIPTION_USAGE_TIMEOUT_SECS_LIMITS = { min: 3, max: 120 } as const
export const SUBSCRIPTION_USAGE_REFRESH_INTERVAL_MINS_LIMITS = { min: 0, max: 1440 } as const

/** 归一化用量查询设置：缺省字段回填默认值，越界值收敛到允许范围。 */
export function normalizeSubscriptionUsageSettings(value: unknown): SubscriptionUsageSettings {
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return {
    timeoutSecs: clampSettingsInteger(record.timeoutSecs, SUBSCRIPTION_USAGE_TIMEOUT_SECS_LIMITS, DEFAULT_SUBSCRIPTION_USAGE_SETTINGS.timeoutSecs),
    refreshIntervalMins: clampSettingsInteger(record.refreshIntervalMins, SUBSCRIPTION_USAGE_REFRESH_INTERVAL_MINS_LIMITS, DEFAULT_SUBSCRIPTION_USAGE_SETTINGS.refreshIntervalMins),
  }
}

/** 订阅用量卡片上进度条与百分比的口径：已用多少，还是还剩多少。 */
export type SubscriptionQuotaView = 'used' | 'remaining'

/**
 * 订阅用量页面的显示选项。
 *
 * 只保存"看哪个口径"这类纯展示偏好：它不改变 Host 拉取的数据，也不影响任何
 * 额度计算，因此可以安全地下发给所有客户端并在跨设备时保持一致。
 */
export interface SubscriptionReportSettings {
  /** 订阅卡默认展示已用还是剩余；口径只影响读法，不改变数据来源。 */
  quotaView: SubscriptionQuotaView
}

export const DEFAULT_SUBSCRIPTION_REPORT_SETTINGS: SubscriptionReportSettings = { quotaView: 'remaining' }

/** 归一化订阅用量显示选项：只接受两个已知口径，其余一律回落默认值。 */
export function normalizeSubscriptionReportSettings(value: unknown): SubscriptionReportSettings {
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return { quotaView: record.quotaView === 'used' || record.quotaView === 'remaining' ? record.quotaView : DEFAULT_SUBSCRIPTION_REPORT_SETTINGS.quotaView }
}

function clampSettingsInteger(value: unknown, limits: { readonly min: number; readonly max: number }, fallback: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
  return Math.min(limits.max, Math.max(limits.min, numeric))
}

/** 0.1.7 ConfigForm 面向用户的持久化配置；Host-only 会话索引不在其中。 */
export type CodingNsConfig = Omit<CodingNsSettings, 'cliSessions'>

/** Host 运行时状态，与可编辑配置分离，避免泄露到 Client 配置表单。 */
export interface CodingNsRuntimeState {
  readonly cliSessions: CodingNsCliSessionRecord[]
}

/** 跨平台终端 profile；`system` 由 Host 根据平台和已安装 shell 解析。 */
export type TerminalProfileId = 'system' | 'zsh' | 'bash' | 'powershell' | 'cmd' | 'git-bash'
/** 终端持久记录的归属范围；工作区模式允许不同 DSH 会话共享终端。 */
export type TerminalBindingScope = 'workspace' | 'session'

export type TerminalAppearanceTheme = 'inherit' | 'custom'
export type TerminalCursorStyle = 'block' | 'bar' | 'underline'

/** 仅保存可映射到 xterm 公开选项的外观字段。 */
export interface TerminalAppearanceSettings {
  theme: TerminalAppearanceTheme
  background: string | null
  foreground: string | null
  cursorColor: string | null
  fontFamily: string | null
  fontSize: number | null
  lineHeight: number | null
  cursorStyle: TerminalCursorStyle | null
  cursorBlink: boolean | null
  scrollback: number | null
}

export interface TerminalEnhancementSettings {
  /** 缺省按工作区归属；旧设置缺少此字段时由 schema 回填。 */
  bindingScope?: TerminalBindingScope
  defaultProfile: TerminalProfileId
  appearance: TerminalAppearanceSettings
}

/** 工作区会话增强的用户可见设置；每个子能力都可以独立开关。 */
export interface WorkspaceSessionEnhancementSettings {
  showAdapterLogo: boolean
  /** 是否在每个有归档会话的工作区中显示归档入口。 */
  showArchivedSessions: boolean
  /** 是否在工作区菜单提供隐藏与恢复工作区入口。 */
  showWorkspaceHiding: boolean
  /** 插件本地隐藏的工作区 ID；不改变 DSH 原生工作区数据。 */
  hiddenWorkspaceIds: string[]
  /** 是否在对话底部显示订阅与上游用量检测。 */
  showSubscriptionUsage: boolean
  /** 是否在输入工具区显示快捷会话入口。 */
  showQuickPhrases: boolean
  /** 是否索引当前会话所选 Agent 的 Skill，并通过指令快速引用。 */
  showSkillQuickReference: boolean
  /** 是否优化 DSH 自动标题的语义、长度和失败时的兜底文字。 */
  optimizeSessionTitles: boolean
  /** 是否记忆对话窗口与右侧栏的宽度比例；具体比例保存在当前浏览器。 */
  rememberConversationRightbarRatio: boolean
  /** 是否在原生会话行菜单显示永久删除入口（默认关闭）。 */
  enableSessionDeletion: boolean
  /** 插件本地保存的快捷会话条目。 */
  quickPhrases: QuickPhrase[]
  /** 内置快捷会话是否已经完成首次初始化；仅用于兼容旧配置。 */
  quickPhrasesSeeded: boolean
}

/** 文件管理增强的独立能力开关。 */
export interface FileManagementSettings {
  /** 是否为文件和目录显示右键操作菜单。 */
  menuEnhancement: boolean
  /** 是否为可编辑文本文件显示编辑器入口。 */
  fileEditor: boolean
  /** 是否在当前会话顶部显示“修改文件”视图。 */
  sessionChangedFiles: boolean
}

export const DEFAULT_FILE_MANAGEMENT_SETTINGS: FileManagementSettings = {
  menuEnhancement: true,
  fileEditor: true,
  sessionChangedFiles: true,
}

/** 可复用的快捷会话文本。 */
export interface QuickPhrase {
  id: string
  text: string
}

/** 首次启用快捷会话时提供的内置指令。 */
export const DEFAULT_QUICK_PHRASES: QuickPhrase[] = [
  { id: 'builtin-quick-1', text: '请将本次会话变更的所有代码提交到git暂存区，然后总结一条中文的提交信息' },
  { id: 'builtin-quick-2', text: '分析本项目模块的代码实现，并分析存在的问题' },
  { id: 'builtin-quick-3', text: '分析当前项目中的未提交文件，按照功能模块进行分类提交，提交信息格式请参考我最近的提交记录' },
  { id: 'builtin-quick-4', text: '请给出完整的开发提示词，我将在新的页面中继续开发' },
]

/** 局域网访问 DSH 的持久化配置；dshPort 为 0 表示启动时自动探测，大于 0 时启动前仍会探测，端口已变化则回写新值。 */
export interface LanAccessDshSettings {
  autoStart: boolean
  listenHost: string
  listenPort: number
  dshPort: number
}

export interface LoginProtectionScopes {
  /** 局域网网卡入口。 */
  lan: boolean
  /** Codingns4DSH 中继入口。 */
  relay: boolean
}

/** 登录保护的公开设置；密码哈希仅保存在 Host 私有凭据文件中。 */
export interface LanAccessDshLoginSettings {
  enabled: boolean
  username: string
  passwordConfigured: boolean
  timeoutSeconds: number
  scopes: LoginProtectionScopes
}

export const CODINGNS_SETTINGS_NAMESPACE = 'codingns'
/** DSH 配置表单可能使用的插件 entry id；scoped 包名是当前 Bundle 的正式 ID。 */
export const CODINGNS_SETTINGS_ENTRY_IDS = [
  '@jingyi0605/codingns4dsh',
  'codingns4dsh',
  CODINGNS_SETTINGS_NAMESPACE,
] as const

export function isCodingNsSettingsEntryId(value: unknown): value is typeof CODINGNS_SETTINGS_ENTRY_IDS[number] {
  return typeof value === 'string' && (CODINGNS_SETTINGS_ENTRY_IDS as readonly string[]).includes(value)
}

export const CODINGNS_CONTROL_BASE_URL_FIELD = 'controlBaseUrl'
export const CODINGNS_CONTROL_BASE_URLS_FIELD = 'controlBaseUrls'
export const CODINGNS_MODULES_FIELD = 'modules'
export const CODINGNS_LAN_ACCESS_DSH_FIELD = 'lanAccessDsh'
export const CODINGNS_TERMINAL_ENHANCEMENT_FIELD = 'terminalEnhancement'
export const CODINGNS_WORKSPACE_SESSION_ENHANCEMENT_FIELD = 'workspaceSessionEnhancement'
export const CODINGNS_FILE_MANAGEMENT_FIELD = 'fileManagement'
export const CODINGNS_SUBSCRIPTION_USAGE_FIELD = 'subscriptionUsage'
export const CODINGNS_SUBSCRIPTION_REPORTS_FIELD = 'subscriptionReports'
export const CODINGNS_SESSION_TRANSLATION_FIELD = 'sessionTranslation'
export const CODINGNS_GIT_MANAGEMENT_FIELD = 'gitManagement'
export const CODINGNS_SUBAGENT_BRIDGE_FIELD = 'subagentBridge'
export const DEFAULT_CODINGNS_CONTROL_BASE_URL = 'https://channel.codingns.com:1443'
export const DEFAULT_CODINGNS_CONTROL_BASE_URLS = [DEFAULT_CODINGNS_CONTROL_BASE_URL]
/** 控制站的网页登录地址，用于注册 Codingns4DSH 账号。 */
export const CODINGNS_CONTROL_STATION_URL = 'https://channel.codingns.com:1443'
/** 独立 H5 登录页面地址；登录控制站后可从设置页复制给其他设备。 */
export const CODINGNS_H5_LOGIN_URL = 'https://dsh.codingns.com'
export const DEFAULT_TERMINAL_ENHANCEMENT_SETTINGS: TerminalEnhancementSettings = {
  bindingScope: 'workspace',
  defaultProfile: 'system',
  appearance: {
    theme: 'inherit',
    background: null,
    foreground: null,
    cursorColor: null,
    fontFamily: null,
    fontSize: null,
    lineHeight: null,
    cursorStyle: null,
    cursorBlink: null,
    scrollback: null,
  },
}
export const DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS: WorkspaceSessionEnhancementSettings = {
  showAdapterLogo: true,
  showArchivedSessions: true,
  showWorkspaceHiding: true,
  hiddenWorkspaceIds: [],
  showSubscriptionUsage: true,
  showQuickPhrases: true,
  showSkillQuickReference: true,
  optimizeSessionTitles: false,
  rememberConversationRightbarRatio: false,
  enableSessionDeletion: false,
  quickPhrases: DEFAULT_QUICK_PHRASES.map((phrase) => ({ ...phrase })),
  quickPhrasesSeeded: true,
}
export const DEFAULT_CODINGNS_SETTINGS: CodingNsSettings = {
  controlBaseUrl: DEFAULT_CODINGNS_CONTROL_BASE_URL,
  controlBaseUrls: [...DEFAULT_CODINGNS_CONTROL_BASE_URLS],
  modules: {},
  agentAdapters: {},
  agentAdapterPreferences: {},
  subagentBridge: DEFAULT_SUBAGENT_BRIDGE_SETTINGS,
  sessionTranslation: DEFAULT_SESSION_TRANSLATION_SETTINGS,
  sessionHandleEviction: DEFAULT_SESSION_HANDLE_EVICTION_SETTINGS,
  gitManagement: DEFAULT_GIT_MANAGEMENT_SETTINGS,
  terminalEnhancement: DEFAULT_TERMINAL_ENHANCEMENT_SETTINGS,
  workspaceSessionEnhancement: DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS,
  fileManagement: DEFAULT_FILE_MANAGEMENT_SETTINGS,
  subscriptionUsage: DEFAULT_SUBSCRIPTION_USAGE_SETTINGS,
  subscriptionReports: DEFAULT_SUBSCRIPTION_REPORT_SETTINGS,
  lanAccessDsh: {
    autoStart: false,
    listenHost: '127.0.0.1',
    listenPort: 13080,
    dshPort: 0,
  },
}

/** 重启生效模块在当前进程启动时捕获的有效状态。 */
export type RestartFeatureStates = Readonly<Record<string, boolean>>

export function captureRestartFeatureStates(
  descriptors: readonly FeatureDescriptor[],
  settings: CodingNsSettings | undefined,
  dshVersion?: string,
): Record<string, boolean> {
  const states: Record<string, boolean> = {}
  for (const descriptor of descriptors) {
    if (descriptor.activation === 'restart') {
      states[descriptor.name] = isFeatureDshVersionCompatible(descriptor, dshVersion)
        && isFeatureEnabled(descriptor, settings)
    }
  }
  return states
}

/**
 * 判定一个功能模块当前是否应当启用。
 *
 * 常驻模块（ui.alwaysEnabled）始终启用；其余模块读取设置里的用户意图，
 * 用户没有表达过意图时使用模块自己声明的 enabledByDefault。
 */
export function isFeatureEnabled(
  descriptor: FeatureDescriptor,
  settings: CodingNsSettings | undefined,
): boolean {
  if (descriptor.disabled === true) return false
  if (descriptor.ui?.alwaysEnabled === true) return true
  return settings?.modules[descriptor.name] ?? descriptor.enabledByDefault
}

/** 汇总当前应当启用的模块名，交给 FeatureRegistry.reconcile 对齐状态。 */
export function enabledFeatureNames(
  descriptors: readonly FeatureDescriptor[],
  settings: CodingNsSettings | undefined,
  restartStates?: RestartFeatureStates,
  dshVersion?: string,
): string[] {
  const names: string[] = []
  for (const descriptor of descriptors) {
    const enabled = descriptor.activation === 'restart' && restartStates !== undefined
      ? restartStates[descriptor.name] ?? descriptor.enabledByDefault
      : isFeatureEnabled(descriptor, settings)
    if (enabled && isFeatureDshVersionCompatible(descriptor, dshVersion)) names.push(descriptor.name)
  }
  return names
}

/** 判断模块是否可以在当前 DSH 版本运行。未提供运行时版本时保留旧调用方行为。 */
export function isFeatureDshVersionCompatible(
  descriptor: FeatureDescriptor,
  dshVersion?: string,
): boolean {
  if (descriptor.minimumDshVersion === undefined || dshVersion === undefined) return true
  return isDshVersionAtLeast(dshVersion, descriptor.minimumDshVersion)
}
