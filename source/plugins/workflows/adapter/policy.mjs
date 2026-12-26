import {registeredWorkspace} from '../src/workspace.mjs'
// Keep rc.4 service selection local. This code never calls sessionController.prompt
// (a human-origin write) or changes the user's default model.
import {synthetic} from '../src/smoke.mjs'
import {createHash} from 'node:crypto'
import {realpathSync, statSync} from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {homedir} from 'node:os'

export const providers = ['codex','agy','deepseek','api']
const roles = ['architect','dispatcher','design','develop','review','accept']
const smoke = {codex:'gpt-6.1-terra', agy:'gemini-4-hydrogen'}
export const isCli = name => ['codex','agy'].includes(name)
export const cliId = name => name === 'agy' ? 'antigravity' : 'codex'
export const valid = s => typeof s === 'string' && s.length <= 256 && s.trim() === s && !!s && !/[\u0000-\u001f\u007f]/u.test(s)
export const digest = value => createHash('sha256').update(value).digest('hex')
export class Blocked extends Error {
  constructor(code) { super(code); this.code = code }
}
export function requireCheck(value, code) { if (!value) throw new Blocked(code) }
export const codeOf = error => error instanceof Blocked ? error.code : 'CHECK_UNAVAILABLE'

function pinRoot(root) {
  requireCheck(valid(root) && isAbsolute(root) && realpathSync(root) === root, 'ROOT_MISMATCH')
  const st = statSync(root)
  requireCheck(st.isDirectory(), 'ROOT_MISMATCH')
  return [st.dev,st.ino].join(':')
}

function profileCheck(ctx, profile, binding) {
  requireCheck(profile?.isolated === true, 'ISOLATED_PROFILE_REQUIRED')
  requireCheck(profile.mode === undefined || ['acceptance','operation'].includes(profile.mode), 'MODE_INVALID')
  requireCheck(binding && providers.includes(binding.provider) && roles.includes(binding.role)
    && ['root','account','effort','model','workspaceId','hostId','sessionId'].every(key => valid(binding[key])),
    'BINDING_INVALID')
  requireCheck(binding.workspaceId === profile.workspaceId && binding.hostId === profile.hostId
    && binding.root === profile.root, 'SCOPE_MISMATCH')
  const registry = ctx.get('workspaceRegistry')
  requireCheck(registeredWorkspace(registry,binding.workspaceId)?.path === binding.root, 'WORKSPACE_MISMATCH')
  const route = profile.routes?.[binding.provider]
  requireCheck(route && route.account === binding.account, 'ACCOUNT_MISMATCH')
  if (isCli(binding.provider)) requireCheck(valid(route.storeId), 'STORE_REQUIRED')
  if (binding.provider === 'deepseek') requireCheck(route.provider === 'deepseek-account', 'ACCOUNT_ROUTE_REQUIRED')
  if (binding.provider === 'api') requireCheck(valid(route.provider) && /^[a-z0-9_.-]+$/u.test(route.provider)
    && !/^(?:deepseek-account|codingns-cli-|codex|antigravity|agy)/u.test(route.provider), 'API_ROUTE_INVALID')
  if (profile.mode !== 'operation') requireCheck(isCli(binding.provider) && binding.model === smoke[binding.provider],
    'ACCEPTANCE_MODEL_REQUIRED')
  return route
}

export function selectService(ctx, provider) {
  const service = ctx.get(isCli(provider) ? 'codingNsSidechat' : provider === 'deepseek' ? 'crossDeepSeek' : 'llm')
  if (isCli(provider)) {
    requireCheck(service?.nativeReceipts === true && typeof service.askSubscription === 'function'
      && typeof service.models === 'function', 'NATIVE_RECEIPTS_REQUIRED')
  } else {
    requireCheck(typeof ctx.get('llm')?.listModels === 'function'
      && typeof service?.[provider === 'deepseek' ? 'ask' : 'stream'] === 'function', 'PROVIDER_UNAVAILABLE')
  }
  return service
}

async function checkModel(ctx, service, binding, route, mode) {
  let entries
  if (isCli(binding.provider)) {
    const catalog = await service.models(cliId(binding.provider))
    requireCheck(Array.isArray(catalog?.groups) && !catalog.fallback && !catalog.nativeRefreshPending
      && !catalog.nativeCatalogState && (binding.provider !== 'codex' || catalog.officialSubscription === true),
      'LIVE_CATALOG_REQUIRED')
    entries = catalog.groups.flatMap(g => g.models ?? [])
  } else {
    entries = await ctx.get('llm').listModels(route.provider)
  }
  // Bind by exact ID or one unambiguous display name in the active account.
  const candidates = entries.filter(m => valid(m.id) && m.id !== 'provider-default' && m.source !== 'magpie'
    && (m.id === binding.model || m.name === binding.model))
  requireCheck(candidates.length === 1, 'MODEL_UNAVAILABLE')
  const [{id, efforts}] = candidates
  if (isCli(binding.provider)) {
    requireCheck(Array.isArray(efforts) && efforts.includes(binding.effort), 'EFFORT_UNAVAILABLE')
  } else {
    // rc.4 listModels returns names only. Resolve the exact provider/model to
    // validate reasoning effort without touching the interactive default.
    const llm = ctx.get('llm')
    requireCheck(typeof llm.resolveCallConfig === 'function', 'EFFORT_UNAVAILABLE')
    const selection = await llm.resolveCallConfig({provider:route.provider,model:id,reasoningEffort:binding.effort})
    requireCheck(selection?.provider === route.provider && selection.model === id
      && selection.reasoningEffort === binding.effort, 'EFFORT_UNAVAILABLE')
    if (binding.provider === 'api') requireCheck(typeof service.prepareCall === 'function', 'BOUND_CALL_REQUIRED')
  }
  if (mode !== 'operation') {
    requireCheck(id === smoke[binding.provider] &&
      binding.effort === ['minimal','low'].find(tier => efforts.includes(tier)), 'ACCEPTANCE_EFFORT_REQUIRED')
  }
  return id
}

async function checkAccount(ctx, binding) {
  if (binding.provider !== 'deepseek') return
  const account = ctx.get('deepseekAccount')
  requireCheck((await account?.getState())?.status === 'credential-stored', 'SIGNED_OUT')
  const userId = (await account.getDeviceIdentity())?.userId
  requireCheck(userId && digest('dsh-account:' + String(userId)) === binding.account, 'ACCOUNT_MISMATCH')
}

// Validate only the pinned public crossDeepSeek.ask implementation from the
// Mac and Web rc4-20261221a releases. In its fullAccess=false branch this
// implementation calls llm.stream({tools:[], purpose:'private-operation'}).
// A replacement, opaque wrapper or a changed method body needs a fresh audit.
const reviewedQuestion = '3f7b30d23a1e7ddc7189bc13653c85f6b3726a3af5abdd8e51358717f723ad99'
function checkNativeWorkspace(ctx, profile, directory) {
  const home = process.env.DSH_HOME
  requireCheck(valid(home) && home !== join(homedir(),'.dsh') &&
    directory === join(home,'workflows',digest(profile.workspaceId),'adapter') &&
    profile.root !== home && ctx.get('connection')?.allowsRemoteAuthorities === false &&
    ['127.0.0.1','::1','[::1]'].includes(ctx.get('webServer')?.host), 'PRIVATE_HOST_REQUIRED')
  const key = pinRoot(home)
  const st = statSync(home)
  requireCheck(st.uid === process.getuid() && !(st.mode & 0o077), 'PRIVATE_HOST_REQUIRED')
  const api = selectService(ctx,'deepseek')
  requireCheck(digest(Function.prototype.toString.call(api.ask)) === reviewedQuestion,
    'UNREVIEWED_QUESTION_SERVICE')
  return digest([profile.hostId,key,process.pid,reviewedQuestion].join(':'))
}

// Trust only the local launcher / Host integration's live proof, never RPC data
// or text returned by the model. UX28 "read-only" may still allow native read
// tools. Requiring an external capability here is deliberate.
export function policy(ctx, {profile, directory, attest, guard, verify}) {
  const fixed = structuredClone(profile)
  function serviceProof() {
    if (typeof attest === 'function') return attest
    const service = ctx.get('workflowExecutionProof')
    requireCheck(typeof service?.attest === 'function', 'ISOLATION_PROOF_UNAVAILABLE')
    return binding => service.attest(binding)
  }
  const native = provider => provider === 'deepseek' && fixed?.mode === 'operation' &&
    typeof attest !== 'function' && !ctx.get('workflowExecutionProof')
  function inspect(provider) {
    const info = {protocol:1, transport:'isolated-question', ordinarySessions:false, resumeNative:false,
      inputLimit:4000, snapshotLimit:48000, outputLimit:64000}
    try {
      requireCheck(fixed?.isolated === true, 'ISOLATED_PROFILE_REQUIRED')
      requireCheck(typeof verify === 'function' && typeof guard?.issue === 'function' &&
        typeof guard?.consume === 'function', 'GUARD_UNAVAILABLE')
      if (native(provider)) checkNativeWorkspace(ctx,fixed,directory)
      else serviceProof()
      return {...info, ok:true}
    } catch (e) { return {...info, ok:false, code:codeOf(e)} }
  }
  async function prepare(binding) {
    const readiness = inspect(binding.provider)
    requireCheck(readiness.ok, readiness.code)
    const route = profileCheck(ctx, fixed, binding)
    const fingerprint = pinRoot(binding.root)
    const service = selectService(ctx, binding.provider)
    const model = await checkModel(ctx, service, binding, route, fixed.mode)
    const accountOnly = native(binding.provider)
    const llm = ctx.get('llm')
    let generation, readCost
    const attestNow = async () => {
      if (accountOnly) {
        const current = checkNativeWorkspace(ctx,fixed,directory)
        requireCheck(!generation || generation === current, 'INSTANCE_CHANGED')
        generation = current
      } else {
        const proof = await serviceProof()(Object.freeze({...binding, model}))
        requireCheck(proof?.protocol === 1 && valid(proof.generation), 'PROTOCOL_MISMATCH')
        // A fixture-scoped, owner-started UX28 question can only use the
        // fixed sum task in an empty project. Ordinary profiles require no tools.
        const sample = synthetic(fixed) && isCli(binding.provider) &&
          proof.readOnlySample === 'sum-v1' && proof.empty === true &&
          fixed.outputs?.length===1 && fixed.outputs[0]==='sum.mjs' &&
          fixed.routes[binding.provider]?.testModel===model &&
          fixed.routes[binding.provider]?.testEffort===binding.effort
        requireCheck(proof.isolated === true && (proof.noTools === true || sample), 'TOOL_ISOLATION_REQUIRED')
        requireCheck(proof.hostId === binding.hostId && proof.workspaceId === binding.workspaceId
          && proof.root === binding.root && proof.account === binding.account
          && proof.provider === binding.provider && (!isCli(binding.provider) || proof.storeId === route.storeId)
          && (isCli(binding.provider) || proof.providerId === route.provider), 'PROOF_MISMATCH')
        requireCheck(!generation || generation === proof.generation, 'INSTANCE_CHANGED')
        generation = proof.generation
        if (binding.provider === 'api') {
          requireCheck(route.hardLimit === true && Number.isSafeInteger(fixed.maxCostCents) &&
            Number.isSafeInteger(proof.limitCents) && proof.limitCents > 0 && proof.limitCents <= fixed.maxCostCents &&
            typeof proof.readCost === 'function', 'COST_RECEIPT_REQUIRED')
          readCost = proof.readCost.bind(proof)
        }
      }
      await checkAccount(ctx, binding)
      if (!isCli(binding.provider)) requireCheck(ctx.get('llm') === llm, 'INSTANCE_CHANGED')
      profileCheck(ctx, fixed, binding)
      requireCheck(selectService(ctx, binding.provider) === service, 'INSTANCE_CHANGED')
      requireCheck(pinRoot(binding.root) === fingerprint, 'ROOT_MISMATCH')
    }
    await attestNow()
    return {service, route, model, generation, attestNow, readCost:ref => readCost(ref)}
  }
  return {inspect, prepare}
}
