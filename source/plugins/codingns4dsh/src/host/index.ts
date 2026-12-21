import type { Context } from '@deepseek-ai/cordis'
import { FeatureRegistry } from '../features/registry.js'
import { enabledFeatureNames } from '../shared/contracts/config.js'
import { createCliAdaptersFeature } from './features/index.js'
import type { CodingNsHostServices } from './features/types.js'
import { registerCodingNsRpc } from './rpc.js'
import { CodingNsRpcTable } from './rpc-table.js'
import { registerCodingNsSettings } from './settings.js'
import { createCodingNsNativeSessionBridge } from './native-session-bridge.js'
import { detectRuntimeDshVersion, DSH_VERSION_INJECTION_NAME } from './dsh-runtime-version.js'
import { createDshCapabilityRegistry } from '../dsh-capabilities/index.js'
import { debugInfo } from '../shared/debug.js'
import type { DshHostSettingsProvider } from '../dsh-capabilities/host/config-forms-adapter.js'
import { hostConnectionServices } from '../dsh-capabilities/host/connection-peer-adapter.js'
import { registerProviderIconRoutes } from './provider-icon-assets.js'

/** Mount the subscription pilot on the official DSH Host. */
export async function apply(ctx?: Context): Promise<void> {
  if (ctx === undefined) return
  const dshVersion = await detectRuntimeDshVersion()

  ctx.inject(['settings', 'webServer', ...hostConnectionServices(dshVersion)], async (hostCtx) => {
    const settingsContext = hostCtx as Context & { readonly settings: DshHostSettingsProvider }
    const settings = registerCodingNsSettings(settingsContext, () => ctx.fiber.config)
    const indexEvents = hostCtx as unknown as { on(name: string, listener: (table: unknown[]) => void): unknown }
    indexEvents.on('webserver/index-inject', (table) => {
      table.push({ kind: 'global', name: DSH_VERSION_INJECTION_NAME, value: dshVersion })
    })
    hostCtx.effect(() => registerProviderIconRoutes(hostCtx.connection.fetch), 'codingns4dsh: provider icons')
    const services: CodingNsHostServices = {
      rpc: new CodingNsRpcTable(),
      dshContext: hostCtx,
      dshVersion,
      settings,
      settingsProvider: settingsContext.settings,
      events: {
        on: (name: string, listener: (...args: any[]) => any, options?: unknown): unknown =>
          hostCtx.on(name as never, listener as never, options as never),
        emit: hostCtx.emit.bind(hostCtx),
      },
      nativeSessions: createCodingNsNativeSessionBridge(hostCtx, dshVersion),
    }
    const capabilityProfile = createDshCapabilityRegistry(dshVersion, 'host', hostCtx).getProfile(hostCtx)
    const registry = new FeatureRegistry<CodingNsHostServices>(services, capabilityProfile)
    registry.registerMany([createCliAdaptersFeature({ subscriptionOnly: true })])
    registry.validate()

    let markFeaturesReady!: () => void
    const featuresReady = new Promise<void>(resolve => { markFeaturesReady = resolve })
    registerCodingNsRpc(hostCtx, services.rpc, services.settingsProvider, featuresReady)

    hostCtx.effect(() => {
      const sync = (): void => {
        const enabled = enabledFeatureNames(registry.descriptors(), settings.get(), {}, dshVersion)
        debugInfo('codingns4dsh: host feature sync', { enabled, states: registry.list() })
        void registry.reconcile(enabled)
          .catch((error: unknown) => console.error('codingns4dsh: feature activation failed', error))
          .finally(markFeaturesReady)
      }
      sync()
      const unwatch = settings.watch(sync)
      return async () => {
        unwatch()
        markFeaturesReady()
        await registry.reconcile([])
      }
    }, 'codingns4dsh: feature activation')
  })
}

export {
  HOST_FEATURES,
  createAuthFeature,
  createLanAccessDshFeature,
  createTerminalStatusFeature,
  createHostFeatures,
  createCliAdaptersFeature,
  createTerminalProcessFeature,
  createGitManagementFeature,
  createFileManagementFeature,
  createPeerHostFeature,
} from './features/index.js'
export type {
  CodingNsHostServices,
} from './features/index.js'
export { CodingNsSettingsSchema, registerCodingNsSettings } from './settings.js'
export { createCodingNsRpcHandler, createCodingNsSettingsRpcHandler, registerCodingNsRpc } from './rpc.js'
export {
  AGGREGATED_HOST_RPC_ROUTES,
  AggregatedHostTransportError,
  AggregatedHostTransportService,
  PeerHostAggregatedTransport,
  type AggregatedHostLocalHandlers,
  type AggregatedHostPeerHandlers,
  type AggregatedHostTransportOptions,
} from './modules/peer-host/aggregated-host-transport.js'
export {
  FileAggregateWorkspaceOrderStore,
  VirtualWorkspaceRegistry,
  type AggregateWorkspaceOrderStore,
  type VirtualSessionEntry,
  type VirtualWorkspaceEntry,
} from './modules/peer-host/peer-host-virtual-registry.js'
export {
  DSH_NATIVE_REMOTE_METHODS,
  isDshNativeRemoteMethod,
  rewriteNativeRequestIds,
  rewriteNativeResponseIds,
  type DshNativeRemoteMethod,
  type VirtualIdResolver,
} from './modules/peer-host/peer-host-native-protocol.js'
export {
  DebugWorkspaceService,
  NodeDebugPortInspector,
  type DebugPortCheck,
  type DebugPortInspector,
  type DebugPortProcess,
  type DebugProxyBinding,
} from './debug.js'
export {
  CodingNsRpcError,
  CodingNsRpcTable,
  type CodingNsRpcHandler,
  type CodingNsRpcTarget,
} from './rpc-table.js'

export { CodingNsAuthSession } from './auth-session.js'
export {
  createCodingNsNativeSessionBridge,
  type CodingNsNativeSessionBridge,
  type CodingNsNativeSessionController,
  type CodingNsNativeSessionStore,
  type CodingNsNativeWorkspaceController,
  type CodingNsNativeRequestContext,
  type CodingNsNativeUsageSample,
} from './native-session-bridge.js'
export {
  repairLegacySessionLog,
  repairLegacySessionLogs,
  type LegacySessionRepairOptions,
  type LegacySessionRepairReport,
} from './session-migration-repair.js'
export {
  defaultLegacySettingsPath,
  parseLegacyImportedSessionRecords,
  readLegacyImportedSessionRecords,
} from './cli-adapters/legacy-session-settings.js'
export { CommandCodeDriver } from './cli-adapters/command-code-driver.js'
export {
  startSubagentBridgeServer,
  type SubagentBridgeServer,
  type SubagentBridgeDispatchRequest,
  type SubagentBridgeDispatchResult,
} from './cli-bridge/bridge-server.js'
export {
  createSubagentBridgeRuntime,
  getSubagentBridge,
  setSubagentBridge,
  type SubagentBridgeRuntime,
  type SubagentBridgeRedirect,
} from './cli-bridge/bridge-holder.js'
export { dispatchBridgeSubagent, type BridgeAgentRegistry, type SubagentBridgeDispatchDeps } from './cli-bridge/dispatch.js'
export {
  dispatchNativeSubagent,
  NATIVE_SUBAGENT_TIMEOUT_MS,
  BACKGROUND_NATIVE_SUBAGENT_TIMEOUT_MS,
  type NativeParentAgent,
  type NativeSubagentDispatchRequest,
  type NativeSubagentDispatchResult,
} from './cli-adapters/native-subagent-dispatch.js'
export { CommandCodeSubscriptionService, readCommandCodeApiKey } from './cli-adapters/command-code-subscription.js'
export {
  ProviderSubscriptionService,
  CodexSubscriptionService,
  ClaudeCodeSubscriptionService,
  DeepseekSubscriptionService,
  Sub2ApiUsageService,
  type Sub2ApiReadResult,
  OpenCodeSubscriptionService,
  type DeepseekSubscriptionOptions,
  type Sub2ApiSource,
  type Sub2ApiUsageOptions,
  isSub2ApiUsageSignature,
} from './cli-adapters/provider-subscription.js'
export {
  NewApiSubscriptionService,
  normalizeNewApiUsage,
  normalizeNewApiBilling,
  resolveNewApiSources,
  isOfficialAgentBaseUrl,
  type NewApiReadResult,
  type NewApiSource,
  type NewApiSubscriptionOptions,
} from './cli-adapters/new-api-subscription.js'
export {
  CustomUpstreamClassifier,
  mergeCustomUpstreamCandidates,
  type CustomUpstreamCandidate,
  type CustomUpstreamClassification,
  type CustomUpstreamClassifierOptions,
  type CustomUpstreamKind,
  type CustomUpstreamReadResult,
  type CustomUpstreamReaders,
  type CustomUpstreamSource,
} from './cli-adapters/custom-upstream-classifier.js'
export {
  CodeBuddySubscriptionService,
  normalizeCodeBuddySummary,
  type CodeBuddySubscriptionOptions,
} from './cli-adapters/codebuddy-subscription.js'
export { QoderSubscriptionService, readLatestQoderQuota, type QoderSubscriptionOptions } from './cli-adapters/qoder-subscription.js'
export { OfficialProviderSubscriptionService, type OfficialProviderSubscriptionOptions } from './cli-adapters/official-provider-subscription.js'
export {
  MODEL_PROVIDER_DEFINITIONS,
  identifyModelProvider,
  normalizeProviderBaseUrl,
  normalizeProviderName,
  thirdPartyProvider,
  type ProviderDefinition,
  type ProviderIdentity,
  type ProviderSubscriptionCapability,
  type ProviderSubscriptionReader,
} from './cli-adapters/provider-registry.js'
export { ClaudeCodeDriver } from './cli-adapters/claude-driver.js'
export { KimiCliDriver } from './cli-adapters/kimi-driver.js'
export { GeminiCliDriver } from './cli-adapters/gemini-driver.js'
export { PiAgentDriver } from './cli-adapters/pi-driver.js'
export { CodexAppServerDriver } from './cli-adapters/codex-driver.js'
export { OpenCodeDriver } from './cli-adapters/opencode-driver.js'
export { GrokBuildDriver } from './cli-adapters/grok-driver.js'
export { AntigravityDriver } from './cli-adapters/antigravity-driver.js'
export { AcpCliDriver } from './cli-adapters/acp-cli-driver.js'
export { CursorCliDriver } from './cli-adapters/cursor-driver.js'
export { KiroCliDriver } from './cli-adapters/kiro-driver.js'
export {
  CodeBuddyCliDriver,
  CodeBuddyDriver,
  CodeBuddyCnCliDriver,
  CodeBuddyCnDriver,
  WorkBuddyCliDriver,
  CODEBUDDY_PROFILE,
  CODEBUDDY_CN_PROFILE,
  WORKBUDDY_PROFILE,
  type CodeBuddyRuntimeProfile,
  type CodeBuddyDriverOptions,
} from './cli-adapters/codebuddy-driver.js'
export {
  QoderCliDriver,
  QODER_PROFILES,
  type QoderCliProfile,
  type QoderCliDriverOptions,
} from './cli-adapters/qoder-driver.js'
export { StandardStreamDriver } from './cli-adapters/standard-stream-driver.js'
export { JsonRpcProcess } from './cli-adapters/json-rpc-process.js'
export { HttpSseClient } from './cli-adapters/http-sse-client.js'
export { CodingNsCliAdapterRegistry } from './cli-adapters/registry.js'
export {
  CodingNsCliSessionStore,
  type CodingNsCliSessionPersistence,
  type CodingNsCliSessionPatch,
  type CodingNsCliProviderStatePatch,
  type CodingNsCliSessionStoreOptions,
} from './cli-adapters/session-store.js'
export type {
  CodingNsCliDriver,
  CodingNsCliSessionProbeInput,
  CodingNsCliSessionProbeResult,
  CodingNsCliSessionProbeState,
} from './cli-adapters/driver.js'
export {
  CODINGNS_CONTROL_API_PATHS,
  CodingNsControlApiError,
  HttpCodingNsControlApiClient,
  type CodingNsControlApiClient,
  type CodingNsControlClient,
  type HttpCodingNsControlApiClientOptions,
} from './control-api-client.js'
export {
  InMemoryCodingNsCredentialStore,
  FileCodingNsCredentialStore,
  InMemoryDshDeviceCredentialStore,
  FileDshDeviceCredentialStore,
  type CodingNsCredentialStore,
  type HostCredentialRecord,
  type DshDeviceCredentialStore,
} from './credential-store.js'
export {
  startDshHostDeviceRuntime,
  type DshHostDeviceRuntime,
  type DshHostDeviceRuntimeOptions,
} from './dsh-device-runtime.js'
export { createDshRpcGatewayFeature } from './dsh-gateway-feature.js'
export {
  createLocalDshWebRuntimeProvider,
  createRemoteWebRuntimeFeature,
  type DshWebAsset,
  type DshWebBoot,
  type DshWebRuntimeProvider,
  type DshWebSession,
  type DshWebSocketLike,
  type LocalDshWebRuntimeProviderOptions,
  type RemoteWebRuntimeFeatureOptions,
} from './remote-web-runtime.js'
export type {
  LoginByEmailResponse,
  RefreshTokenRequest,
  RefreshTokenResponse,
} from './control-api-client.js'
export {
  LanAccessDshError,
  LanAccessDshProxy,
  FileLanAccessDshLoginStore,
  InMemoryLanAccessDshLoginStore,
  createLanAccessDshRpcHandler,
  createNodeLanAccessDshRuntime,
  normalizeLanAccessDshConfig,
  openLoginProtectionSession,
  resolveLanAccessDshPwaResponse,
  synthLanResponse,
  verifyLoginProtectionSession,
  type LanAccessDshRuntime,
  type LanAccessDshStream,
  type LanAccessDshLoginRecord,
  type LanAccessDshLoginStore,
  type LanSynthesizedResponse,
} from './lan-access-dsh.js'
export { injectDshWebPwaMetadata, injectDshWebTransportOwnership, CODINGNS_PWA_METADATA_MARKUP } from './index-injection.js'
export {
  PWA_ASSET_PREFIX,
  PWA_MANIFEST_PATH,
  PWA_SERVICE_WORKER_PATH,
  createLanAccessDshPwaBundle,
  createLanAccessDshPwaProvider,
  createPwaClientScript,
  createPwaIconPng,
  createPwaManifest,
  createPwaServiceWorkerScript,
  type LanAccessDshPwaAsset,
  type LanAccessDshPwaBundle,
  type LanAccessDshPwaProvider,
} from './modules/pwa/index.js'
export { applyViewportFitTap, hasViewportFit } from './modules/pwa/pwa-viewport.js'
export {
  CODINGNS_TUNNEL_DATA_CHANNEL_LABEL,
  FileHostDtlsIdentityStore,
  createRegisteredHostSignalingSocket,
  adaptWeriftPeerConnection,
  createWeriftPeerConnectionFactory,
  type WeriftPeerConnectionLike,
  ensureHostDtlsIdentity,
  formatHostDtlsFingerprint,
  generateHostDtlsIdentity,
  startHostRelayRuntime,
  type HostDtlsIdentityMaterial,
  type HostDtlsIdentityStore,
  type HostRelayRuntime,
  type HostRelayRuntimeOptions,
  type HostRelaySession,
  type HostSignalingSocket,
} from './relay-tunnel-runtime.js'
export * from './terminal/index.js'
export { PeerHostWebSocketGateway, PEER_HOST_WS_PATH } from './modules/peer-host/peer-host-ws-gateway.js'
export {
  createPeerHostRelayConnector,
  PeerHostReconnectManager,
  type PeerHostRelayConnectorOptions,
  type PeerHostRelayTransportFactory,
  type PeerHostReconnectManagerOptions,
  type PeerHostReconnectSnapshot,
  type PeerHostReconnectState,
} from './modules/peer-host/peer-host-relay.js'
export {
  createPeerHostDiagnosticSink,
  peerHostSafeError,
  toPeerHostDiagnosticSnapshot,
  type PeerHostDiagnosticSink,
  type PeerHostDiagnosticSnapshot,
} from './modules/peer-host/peer-host-diagnostics.js'
