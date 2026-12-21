import type { JsonRpcProcess } from './json-rpc-process.js'
import { isRecord } from './rpc-driver-utils.js'

/** Only the driver, before opening a thread or submitting a turn, emits this failure. */
export class CodexAccountPreflightError extends Error {}

/** Confirm the account through the CLI that owns it, without requesting a token refresh. */
export async function readCodexOfficialSubscription(rpc: JsonRpcProcess, signal?: AbortSignal): Promise<boolean | undefined> {
  try {
    signal?.throwIfAborted()
    const response = await rpc.request('account/read', { refreshToken: false }, { signal, cancelOnAbort: false, killOnAbort: false })
    if (!isRecord(response)) return undefined
    if (response.requiresOpenaiAuth === false) return false
    const account = response.account
    if (!isRecord(account)) return undefined
    switch (account.type) {
      case 'chatgpt': return response.requiresOpenaiAuth === true ? true : undefined
      case 'apiKey':
      case 'amazonBedrock':
      case 'gcp': return false
      default: return undefined
    }
  } catch {
    // Older servers and providers may omit account details. Keep the status unknown.
    return undefined
  }
}
