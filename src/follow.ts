const MAX_REDIRECTS = 20

/**
 * GET with redirects followed here, not inside fetch, so each hop's body can be
 * let go of first. An unread body makes undici throw outside any promise when
 * the host then hangs up, and fetch's own `redirect: 'follow'` leaves them unread.
 */
export async function fetchFollowing(
  doFetch: typeof fetch,
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
): Promise<{ res: Response; finalUrl: string }> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await doFetch(current, { ...init, redirect: 'manual' })
    const location = res.headers.get('location')
    if (res.status < 300 || res.status >= 400 || location === null) return { res, finalUrl: current }
    await res.body?.cancel().catch(() => {})
    current = new URL(location, current).toString()
  }
  throw new Error('too many redirects')
}
