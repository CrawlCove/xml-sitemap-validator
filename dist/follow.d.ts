/**
 * GET with redirects followed here, not inside fetch, so each hop's body can be
 * let go of first. An unread body makes undici throw outside any promise when
 * the host then hangs up, and fetch's own `redirect: 'follow'` leaves them unread.
 */
export declare function fetchFollowing(doFetch: typeof fetch, url: string, init: {
    headers: Record<string, string>;
    signal: AbortSignal;
}): Promise<{
    res: Response;
    finalUrl: string;
}>;
