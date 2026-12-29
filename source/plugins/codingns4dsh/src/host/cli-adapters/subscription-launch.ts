/** Keep these overrides scoped to the official app-server child. */
export const CODEX_SUBSCRIPTION_ARGS = [
  '-c', 'model_provider="openai"',
  '-c', 'openai_base_url="https://chatgpt.com/backend-api/codex"',
  '-c', 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
] as const

const CODEX_ROUTE_ENV = new Set([
  'CODEX_ACCESS_TOKEN', 'CODEX_API_KEY', 'CODEX_BASE_URL', 'CODEX_HOME', 'CODEX_CHATGPT_BASE_URL', 'CODEX_CHATGPT_AUTH_TOKEN',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
  'OPENAI_CUSTOM_AUTHORIZATION', 'OPENAI_CUSTOM_AUTHORIZATION_HEADER',
])
const AGY_ROUTE_ENV = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS',
  'AGY_ADC_AUTH', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GOOGLE_CLOUD_LOCATION',
])

function withoutRouteOverrides(environment: NodeJS.ProcessEnv, routeKeys: ReadonlySet<string>): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !routeKeys.has(key.toUpperCase())))
}

const PROXY_ENV = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])

export function subscriptionRoute(adapterId?: string): string | undefined {
  if (adapterId === 'codex') return process.env.CODINGNS_CODEX_PROXY?.trim()
  if (adapterId === 'antigravity') return process.env.CODINGNS_ANTIGRAVITY_PROXY?.trim()
  return undefined
}

export function directEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withoutRouteOverrides(environment, PROXY_ENV)
}

function subscriptionProxy(environment: NodeJS.ProcessEnv, key: string): NodeJS.ProcessEnv {
  // A turn may supply additional environment values. It cannot override the host's route.
  const value = process.env[key]?.trim() || environment[key]?.trim()
  if (value === 'disabled') throw new Error(`${key} is disabled by this host`)
  if (value === 'direct') return directEnvironment(environment)
  if (!value) return environment
  const url = URL.parse(value)
  if (url === null || url.protocol !== 'http:' || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${key} must be an HTTP proxy origin without credentials`)
  }

  // An inherited bypass for a vendor host would override the selected route.
  const bypass = 'localhost,127.0.0.1,::1'
  return {
    ...withoutRouteOverrides(environment, PROXY_ENV),
    HTTP_PROXY: url.origin,
    http_proxy: url.origin,
    HTTPS_PROXY: url.origin,
    https_proxy: url.origin,
    NO_PROXY: bypass,
    no_proxy: bypass,
  }
}

export function codexSubscriptionEnvironment(environment: NodeJS.ProcessEnv, codexHome: string): NodeJS.ProcessEnv {
  return { ...subscriptionProxy(withoutRouteOverrides(environment, CODEX_ROUTE_ENV), 'CODINGNS_CODEX_PROXY'), CODEX_HOME: codexHome }
}

export function antigravitySubscriptionEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return subscriptionProxy(withoutRouteOverrides(environment, AGY_ROUTE_ENV), 'CODINGNS_ANTIGRAVITY_PROXY')
}
