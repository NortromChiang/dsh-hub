/** Build a deliberately invalid URL for the rejection and redaction tests.
 * All userinfo here is synthetic. Preserve the exact path, query and fragment.
 */
export function credentialFixture(base: string, username: string, password: string): string {
  const url = new URL(base)
  const addedSlash = url.href === base + '/'
  url.username = username
  url.password = password
  return addedSlash ? url.href.slice(0, -1) : url.href
}
