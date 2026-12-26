import type { DshDeviceListResponse, DshRelaySignalingTicket } from '../shared/contracts/dsh-device.js'
import type { RelaySignalingTicketResponse } from '../shared/contracts/signaling.js'
import { assertSupportedDshVersion } from '../shared/index.js'
import { installDshTransport } from '../bootstrap/dsh-connection-adapter.js'
import { DshSession } from '../transport/dsh-session.js'
import type { DshHostScope } from '../transport/dsh-envelope.js'
import { DshCodingNsTransport } from '../transport/dsh-transport.js'
import { connectWebRtcClient, type PeerConnectionLike, type SignalingSocketLike } from '../transport/webrtc-client.js'
import type { CodingNsRpcClient } from './features/types.js'
import { createDshTransportDebugLogger } from '../transport/debug.js'
import { assertInjectedDshVersion } from './dsh-runtime-version.js'

/** H5 启动器需要的最小参数；不依赖 Node 或 Cordis 私有实现。 */
export interface DshH5BootstrapOptions {
  readonly rpc: CodingNsRpcClient
  readonly dshDeviceId?: string
  /** 登录保护开启中继范围时使用的短期 Host 签名票据。 */
  readonly loginProtectionToken?: string
  /** 重连时动态读取最新登录保护票据，避免使用已续签前的旧值。 */
  readonly getLoginProtectionToken?: () => string | undefined
  readonly signal?: AbortSignal
  readonly boot?: () => void | Promise<void>
}

export interface DshH5BootstrapResult {
  readonly dshDeviceId: string
  /** 当前 WebRTC ICE 策略，all 表示允许直连，relay 表示强制中转。 */
  readonly relayMode: 'direct' | 'relay'
  readonly registration: ReturnType<typeof installDshTransport>
  readonly dispose: () => Promise<void>
}

/**
 * DSH H5 的最小入口：选择独立 DSH 设备、申请票据、建立 WebRTC，最后才启动远程 DSH。
 * 账号凭据只在 Host RPC 内部使用，浏览器只看到设备摘要和短期票据。
 */
export async function startDshH5Bootstrap(options: DshH5BootstrapOptions): Promise<DshH5BootstrapResult> {
  const dshVersion = assertInjectedDshVersion()
  assertSupportedDshVersion(dshVersion)
  const signal = options.signal
  const debug = createDshTransportDebugLogger({ side: 'h5', component: 'h5-bootstrap' })
  const devices = await callRpc<DshDeviceListResponse>(options.rpc, 'auth/dsh/device/list', {}, signal)
  const device = chooseDshDevice(devices, options.dshDeviceId)
  const loginProtectionToken = (): string | undefined => options.getLoginProtectionToken?.() ?? options.loginProtectionToken
  const firstLoginProtectionToken = loginProtectionToken()
  const firstTicket = await callRpc<DshRelaySignalingTicket>(options.rpc, 'auth/dsh/relayTicket', {
    dshDeviceId: device.dshDeviceId,
    ...(firstLoginProtectionToken === undefined ? {} : { loginProtectionToken: firstLoginProtectionToken }),
  }, signal)
  let generation = 1
  let connection = await connectWebRtcClient(createWebRtcClientOptions(firstTicket, debug))
  let session = new DshSession({ carrier: connection.carrier, role: 'client', generation: String(generation), hostScope: resolveDshHostScope(firstTicket), dshVersion, debug })
  let reconnecting = false
  let stopped = false
  let reconnectRef: ((reconnectSignal?: AbortSignal) => Promise<void>) | undefined
  let unsubscribeConnectionClosed: (() => void) | undefined
  const transport = new DshCodingNsTransport({
    carrier: connection.carrier,
    generation: { id: generation, host: { home: '/' } },
    hostScope: resolveDshHostScope(firstTicket),
    session,
    requireSessionReady: true,
    reconnect: (reconnectSignal) => reconnectRef?.(reconnectSignal) ?? Promise.reject(new Error('DSH 重连尚未就绪')),
    debug,
  })
  const reconnect = async (reconnectSignal?: AbortSignal): Promise<void> => {
    if (stopped || reconnecting) return
    reconnecting = true
    transport.invalidateConnection(new Error('WebRTC connection closed'))
    session.close('旧 WebRTC generation 已失效')
    try {
      for (let attempt = 0; !stopped; attempt += 1) {
        let nextConnection: Awaited<ReturnType<typeof connectWebRtcClient>> | undefined
        let nextSession: DshSession | undefined
        try {
          const waitMs = Math.min(10_000, 500 * (attempt + 1))
          if (attempt > 0) await delay(waitMs, reconnectSignal ?? signal)
          const currentLoginProtectionToken = loginProtectionToken()
          const ticket = await callRpc<DshRelaySignalingTicket>(options.rpc, 'auth/dsh/relayTicket', {
            dshDeviceId: device.dshDeviceId,
            ...(currentLoginProtectionToken === undefined ? {} : { loginProtectionToken: currentLoginProtectionToken }),
          }, reconnectSignal ?? signal)
          nextConnection = await connectWebRtcClient(createWebRtcClientOptions(ticket, debug))
          nextSession = new DshSession({ carrier: nextConnection.carrier, role: 'client', generation: String(generation + 1), hostScope: resolveDshHostScope(ticket), dshVersion, debug })
          nextSession.start()
          await waitForSessionReady(nextSession, reconnectSignal ?? signal, 15_000)
          const previous = connection
          connection = nextConnection
          session = nextSession
          generation += 1
          attachConnectionClose(nextConnection)
          transport.replaceConnection(nextConnection.carrier, nextSession, { id: generation, host: { home: '/' } })
          await previous.close()
          nextConnection = undefined
          nextSession = undefined
          return
        } catch (error) {
          await nextSession?.close()
          await nextConnection?.close()
          debug.log('bootstrap.reconnect.error', { generation, error: error instanceof Error ? error.message : String(error) })
          if (stopped || signal?.aborted || reconnectSignal?.aborted) throw error
        }
      }
    } finally {
      reconnecting = false
    }
  }
  reconnectRef = reconnect
  const attachConnectionClose = (current: Awaited<ReturnType<typeof connectWebRtcClient>>): void => {
    unsubscribeConnectionClosed?.()
    unsubscribeConnectionClosed = current.onClosed((error) => {
      if (stopped || current !== connection) return
      const reason = error ?? new Error('WebRTC connection closed')
      transport.invalidateConnection(reason)
      session.close(reason.message)
    })
  }
  attachConnectionClose(connection)
  let registration: ReturnType<typeof installDshTransport> | undefined
  try {
    session.start()
    await session.waitReady(signal)
    registration = installDshTransport({ dshVersion, transport })
    if (options.boot) await options.boot()
    const dispose = async (): Promise<void> => {
      stopped = true
      unsubscribeConnectionClosed?.()
      unsubscribeConnectionClosed = undefined
      registration?.dispose()
      session.close()
      await transport.close()
      await connection.close()
    }
    return { dshDeviceId: device.dshDeviceId, relayMode: firstTicket.iceTransportPolicy === 'relay' ? 'relay' : 'direct', registration, dispose }
  } catch (error) {
    stopped = true
    unsubscribeConnectionClosed?.()
    unsubscribeConnectionClosed = undefined
    registration?.dispose()
    session.close()
    await transport.close()
    await connection.close()
    throw error
  }
}

function createWebRtcClientOptions(ticket: DshRelaySignalingTicket, debug: ReturnType<typeof createDshTransportDebugLogger>) {
  return {
    signalingTicket: ticket as unknown as RelaySignalingTicketResponse,
    signalingSocketFactory: (url: string) => new WebSocket(url) as unknown as SignalingSocketLike,
    peerConnectionFactory: ({ iceServers, iceTransportPolicy }: { iceServers: readonly { urls: string | string[]; username?: string; credential?: string }[]; iceTransportPolicy: 'all' | 'relay' }) => createPeerConnection({ iceServers, iceTransportPolicy }),
    debug,
  }
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('请求已取消')
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason instanceof Error ? signal.reason : new Error('请求已取消')) }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function waitForSessionReady(session: DshSession, signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
  await withTimeout(session.waitReady(signal), signal, timeoutMs, '等待 DSH session.ready 超时')
}

async function withTimeout<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, message: string): Promise<T> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('请求已取消')
  let timer: ReturnType<typeof setTimeout> | undefined
  let removeAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
        if (signal) {
          const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'))
          signal.addEventListener('abort', onAbort, { once: true })
          removeAbort = () => signal.removeEventListener('abort', onAbort)
        }
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    removeAbort?.()
  }
}

export function chooseDshDevice(response: DshDeviceListResponse, requested?: string) {
  const device = requested === undefined
    ? response.devices.find((item) => item.online && item.status === 'active')
    : response.devices.find((item) => item.dshDeviceId === requested && item.online && item.status === 'active')
  if (!device) throw new Error(requested ? `DSH 设备不可用: ${requested}` : '没有可用的 DSH Host')
  return device
}

/**
 * HostScope 是线上 Tunnel 的共享身份，不是两端各自的视角。
 * Host Runtime 当前以 local 作为 canonical kind；旧 Control API 未下发
 * hostScope 时也必须回退到同一值，否则首个 session.hello 会被 Host 拒绝。
 */
export function resolveDshHostScope(ticket: DshRelaySignalingTicket): DshHostScope {
  const scope = ticket.hostScope
  if (scope !== undefined) {
    if (scope.hostId !== ticket.dshDeviceId) throw new Error('DSH Ticket HostScope 与设备不一致')
    return scope
  }
  return { hostId: ticket.dshDeviceId, kind: 'local' }
}

function createPeerConnection(options: { iceServers: readonly { urls: string | string[]; username?: string; credential?: string }[]; iceTransportPolicy: 'all' | 'relay' }): PeerConnectionLike {
  const Constructor = globalThis.RTCPeerConnection
  if (!Constructor) throw new Error('当前浏览器不支持 RTCPeerConnection')
  return new Constructor({ iceServers: [...options.iceServers], iceTransportPolicy: options.iceTransportPolicy }) as unknown as PeerConnectionLike
}

async function callRpc<T>(rpc: CodingNsRpcClient, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  let result = await rpc.call('/codingns', endpoint, payload, signal)
  // 旧 Host 在 auth 命名空间下暂时暴露 DSH 动作；迁移期间只允许此兼容回退，
  // 数据和身份仍然使用 DSH 独立 DTO，不会回退到 Codingns4DSH binding。
  if (!result.ok && (result.error.code === 'CODINGNS_RPC_NOT_FOUND' || /未知 Codingns4DSH RPC/u.test(result.error.message))) {
    result = await rpc.call('/codingns', `auth/${endpoint}`, payload, signal)
  }
  if (!result.ok) throw new Error(result.error.message)
  return result.value as T
}
