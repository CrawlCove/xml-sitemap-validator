/**
 * Fetch + parse + validate an XML sitemap (or sitemap index, recursively).
 * Network in `fetchSitemapText`; everything else pure and unit-testable.
 */
import { gunzipSync } from 'node:zlib'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { withScheme } from './address.js'
import { fetchFollowing } from './follow.js'

/**
 * Node's fetch sends `accept-language: *` when nothing is set, and some sites
 * cannot read it: rhs.org.uk answered 404 on every page, mozilla.org a redirect.
 * Search engines send no such header. fetch cannot leave it out, but it can be empty.
 */
const NO_LANGUAGE = ''

export type Severity = 'error' | 'warning'

export type FindingCode =
  | 'fetch-error'
  | 'not-found'
  | 'not-xml'
  | 'wrong-root'
  | 'missing-namespace'
  | 'empty'
  | 'too-many-urls'
  | 'too-large'
  | 'invalid-loc'
  | 'cross-host-loc'
  | 'duplicate-loc'
  | 'invalid-lastmod'
  | 'future-lastmod'
  | 'invalid-changefreq'
  | 'invalid-priority'
  | 'too-many-sitemaps'
  | 'url-not-ok'

export interface Finding {
  code: FindingCode
  severity: Severity
  message: string
  /** The <loc> the finding is about, when there is one. */
  loc?: string
}

export interface SitemapEntry {
  loc: string
  lastmod?: string
  changefreq?: string
  priority?: string
}

export interface SitemapReport {
  url: string
  /** Set when `url` redirected; the sitemap that was actually validated. */
  redirectedTo?: string
  kind: 'urlset' | 'sitemapindex' | 'unknown'
  urlCount: number
  bytes: number
  gzipped: boolean
  entries: SitemapEntry[]
  findings: Finding[]
  /** Reports for the child sitemaps of an index. */
  children: SitemapReport[]
}

export interface ValidateOptions {
  /** sitemaps.org limits, overridable for tests. */
  maxUrls: number
  maxBytes: number
  /** How many child sitemaps of an index to fetch and validate. */
  maxSitemaps: number
  timeoutMs: number
  userAgent: string
  /** Optionally request the first N <loc> URLs and flag non-2xx responses. 0 = off. */
  checkUrls: number
  now: () => Date
  fetch?: typeof fetch
}

export const DEFAULT_OPTIONS: ValidateOptions = {
  maxUrls: 50_000,
  maxBytes: 50 * 1024 * 1024,
  maxSitemaps: 50,
  timeoutMs: 15_000,
  userAgent: 'crawlcove-sitemap-validator/1.0 (+https://github.com/CrawlCove/xml-sitemap-validator)',
  checkUrls: 0,
  now: () => new Date()
}

export const SEVERITY: Record<FindingCode, Severity> = {
  'fetch-error': 'error',
  'not-found': 'error',
  'not-xml': 'error',
  'wrong-root': 'error',
  'missing-namespace': 'warning',
  empty: 'warning',
  'too-many-urls': 'error',
  'too-large': 'error',
  'invalid-loc': 'error',
  'cross-host-loc': 'error',
  'duplicate-loc': 'warning',
  'invalid-lastmod': 'error',
  'future-lastmod': 'warning',
  'invalid-changefreq': 'warning',
  'invalid-priority': 'warning',
  'too-many-sitemaps': 'warning',
  'url-not-ok': 'error'
}

const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9'
const CHANGEFREQ = new Set(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never'])
// W3C Datetime as the protocol allows: YYYY, YYYY-MM, YYYY-MM-DD, or full date-time with timezone.
const W3C_DATETIME = /^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?)?)?$/

function finding(code: FindingCode, message: string, loc?: string): Finding {
  return { code, severity: SEVERITY[code], message, ...(loc ? { loc } : {}) }
}

/* ---------- fetching ---------- */

export interface Fetched {
  status: number | null
  /** The URL that actually answered, after redirects (null when nothing answered). */
  finalUrl: string | null
  body: Buffer | null
  contentType: string | null
  fetchError: string | null
}

export async function fetchSitemapText(url: string, opts: ValidateOptions): Promise<Fetched> {
  const doFetch = opts.fetch ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  try {
    const { res, finalUrl } = await fetchFollowing(doFetch, url, { headers: { 'user-agent': opts.userAgent, 'accept-language': NO_LANGUAGE, accept: 'application/xml,text/xml,*/*' }, signal: controller.signal })
    const body = Buffer.from(await res.arrayBuffer())
    return { status: res.status, finalUrl, body, contentType: res.headers.get('content-type'), fetchError: null }
  } catch (err) {
    const name = err instanceof Error ? err.name : String(err)
    return { status: null, finalUrl: null, body: null, contentType: null, fetchError: name === 'AbortError' ? 'TIMEOUT' : (err as Error).message || name }
  } finally {
    clearTimeout(timer)
  }
}

/** Gunzip when the bytes are gzip, regardless of file extension or headers. */
export function decodeBody(body: Buffer): { text: string; gzipped: boolean } {
  if (body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b) return { text: gunzipSync(body).toString('utf8'), gzipped: true }
  return { text: body.toString('utf8'), gzipped: false }
}

/* ---------- parsing + validation (pure) ---------- */

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  // Without this &#x2B; and &#038; stay as they are; ASP.NET and WordPress write them.
  htmlEntities: true,
  trimValues: true,
  cdataPropName: false,
  isArray: (name) => name === 'url' || name === 'sitemap'
})

type Node = Record<string, unknown>

function textOf(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string') return v
  if (typeof v === 'object' && '#text' in (v as Node)) return String((v as Node)['#text'])
  return String(v)
}

/**
 * Two valid forms the checks below would not recognise, turned into the one they do:
 * a text sitemap (one URL per line, which Google accepts), and tags with a prefix
 * (<ns0:urlset>, what Python's ElementTree writes) that stands for the sitemap namespace.
 */
function plainXml(text: string): string {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/).map((l) => l.trim()).filter((l) => l !== '')
  if (lines.length > 0 && lines.every((l) => /^https?:\/\/[^\s<>]+$/i.test(l))) {
    const urls = lines.map((l) => `<url><loc>${l.replace(/&/g, '&amp;')}</loc></url>`)
    return `<urlset xmlns="${SITEMAP_NS}">\n${urls.join('\n')}\n</urlset>`
  }
  const prefix = /<([\w.-]+):(?:urlset|sitemapindex)\b[^>]*>/.exec(text)
  if (prefix && new RegExp(`\\sxmlns:${prefix[1].replace(/[.-]/g, '\\$&')}\\s*=\\s*["']${SITEMAP_NS.replace(/\./g, '\\.')}["']`).test(prefix[0])) {
    const p = prefix[1].replace(/[.-]/g, '\\$&')
    return text.replace(new RegExp(`(</?)${p}:`, 'g'), '$1').replace(new RegExp(`\\sxmlns:${p}(\\s*=)`), ' xmlns$1')
  }
  return text
}

/** Validate sitemap XML text that has already been fetched. Pure. */
export function validateXml(url: string, sent: string, opts: ValidateOptions = DEFAULT_OPTIONS): Omit<SitemapReport, 'children' | 'gzipped'> {
  const findings: Finding[] = []
  const text = plainXml(sent)
  const bytes = Buffer.byteLength(sent, 'utf8')
  const base = { url, urlCount: 0, bytes, entries: [] as SitemapEntry[], findings }

  if (bytes > opts.maxBytes) findings.push(finding('too-large', `${(bytes / 1024 / 1024).toFixed(1)} MB uncompressed; the limit is ${opts.maxBytes / 1024 / 1024} MB per sitemap`))

  const wellFormed = XMLValidator.validate(text)
  if (wellFormed !== true) {
    const looksHtml = /^\s*(<!doctype html|<html)/i.test(text)
    findings.push(finding('not-xml', looksHtml ? 'the response is an HTML page, not XML (a 200 error page or a login wall?)' : `not well-formed XML: ${wellFormed.err.msg} (line ${wellFormed.err.line})`))
    return { ...base, kind: 'unknown' }
  }

  let doc: Node
  try {
    doc = parser.parse(text) as Node
  } catch (err) {
    findings.push(finding('not-xml', `could not parse XML: ${(err as Error).message}`))
    return { ...base, kind: 'unknown' }
  }
  // fast-xml-parser surfaces every processing instruction as a top-level
  // key starting with "?" (the <?xml ...?> prolog, and the <?xml-stylesheet ...?>
  // line that Yoast, Rank Math and most WordPress sitemaps emit so the XML
  // renders as a styled page in a browser). None of those is the root element.
  const rootName = Object.keys(doc).find((k) => !k.startsWith('?') && !k.startsWith('#'))
  if (rootName !== 'urlset' && rootName !== 'sitemapindex') {
    findings.push(finding('wrong-root', `root element is <${rootName ?? 'nothing'}>; expected <urlset> or <sitemapindex>`))
    return { ...base, kind: 'unknown' }
  }
  const root = (doc[rootName] ?? {}) as Node
  if (root['@_xmlns'] !== SITEMAP_NS) findings.push(finding('missing-namespace', `xmlns is ${root['@_xmlns'] ? `"${root['@_xmlns']}"` : 'missing'}; expected "${SITEMAP_NS}"`))

  const itemName = rootName === 'urlset' ? 'url' : 'sitemap'
  const items = (root[itemName] as Node[] | undefined) ?? []
  if (items.length === 0) findings.push(finding('empty', `<${rootName}> contains no <${itemName}> entries`))
  if (rootName === 'urlset' && items.length > opts.maxUrls) findings.push(finding('too-many-urls', `${items.length} URLs; the limit is ${opts.maxUrls} per sitemap — split it and use a sitemap index`))
  if (rootName === 'sitemapindex' && items.length > opts.maxUrls) findings.push(finding('too-many-sitemaps', `${items.length} child sitemaps; the limit is ${opts.maxUrls} per index`))

  const sitemapHost = safeUrl(url)
  const seen = new Set<string>()
  const now = opts.now()
  const entries: SitemapEntry[] = []
  for (const item of items) {
    const loc = textOf(item.loc)
    const entry: SitemapEntry = { loc: loc ?? '' }
    const lastmod = textOf(item.lastmod)
    const changefreq = textOf(item.changefreq)
    const priority = textOf(item.priority)
    if (lastmod !== undefined) entry.lastmod = lastmod
    if (changefreq !== undefined) entry.changefreq = changefreq
    if (priority !== undefined) entry.priority = priority
    entries.push(entry)

    if (!loc) {
      findings.push(finding('invalid-loc', `<${itemName}> without a <loc>`))
      continue
    }
    const parsed = safeUrl(loc)
    if (!parsed || !/^https?:$/.test(parsed.protocol)) {
      findings.push(finding('invalid-loc', `"${loc}" is not an absolute http(s) URL`, loc))
      continue
    }
    if (sitemapHost && parsed.host.replace(/^www\./, '') !== sitemapHost.host.replace(/^www\./, '')) {
      findings.push(finding('cross-host-loc', `${loc} is on a different host than the sitemap (${sitemapHost.host}); search engines ignore it unless the sitemap is cross-submitted via robots.txt`, loc))
    }
    if (seen.has(loc)) findings.push(finding('duplicate-loc', `${loc} appears more than once`, loc))
    seen.add(loc)

    if (lastmod !== undefined) {
      if (!W3C_DATETIME.test(lastmod)) findings.push(finding('invalid-lastmod', `lastmod "${lastmod}" is not W3C Datetime (e.g. 2026-09-29 or 2026-09-29T10:00:00+00:00)`, loc))
      else if (new Date(lastmod).getTime() > now.getTime() + 24 * 3600 * 1000) findings.push(finding('future-lastmod', `lastmod ${lastmod} is in the future`, loc))
    }
    if (changefreq !== undefined && !CHANGEFREQ.has(changefreq)) findings.push(finding('invalid-changefreq', `changefreq "${changefreq}" is not one of ${[...CHANGEFREQ].join('/')}`, loc))
    if (priority !== undefined) {
      const n = Number(priority)
      if (!/^\d?(\.\d+)?$/.test(priority) || Number.isNaN(n) || n < 0 || n > 1) findings.push(finding('invalid-priority', `priority "${priority}" must be a number from 0.0 to 1.0`, loc))
    }
  }

  return { ...base, kind: rootName, urlCount: items.length, entries }
}

function safeUrl(u: string): URL | null {
  try {
    return new URL(u)
  } catch {
    return null
  }
}

/* ---------- orchestration ---------- */

/** Fetch and validate `url`; for a sitemap index, also fetch and validate up to `maxSitemaps` children. */
export async function validateSitemap(url: string, opts: ValidateOptions = DEFAULT_OPTIONS, depth = 0): Promise<SitemapReport> {
  const fetched = await fetchSitemapText(url, opts)
  const empty: SitemapReport = { url, kind: 'unknown', urlCount: 0, bytes: 0, gzipped: false, entries: [], findings: [], children: [] }
  if (fetched.fetchError !== null || fetched.body === null) return { ...empty, findings: [finding('fetch-error', `${url} could not be fetched: ${fetched.fetchError}`)] }
  if (fetched.status === 404 || fetched.status === 410) return { ...empty, findings: [finding('not-found', `${url} returned HTTP ${fetched.status}`)] }
  if (fetched.status !== null && fetched.status >= 400) return { ...empty, findings: [finding('fetch-error', `${url} returned HTTP ${fetched.status}`)] }

  let decoded: { text: string; gzipped: boolean }
  try {
    decoded = decodeBody(fetched.body)
  } catch (err) {
    return { ...empty, bytes: fetched.body.length, findings: [finding('not-xml', `gzip data could not be decompressed: ${(err as Error).message}`)] }
  }
  const report: SitemapReport = { ...validateXml(url, decoded.text, opts), gzipped: decoded.gzipped, children: [] }
  if (fetched.finalUrl !== null && fetched.finalUrl !== url) report.redirectedTo = fetched.finalUrl

  if (report.kind === 'sitemapindex' && depth === 0) {
    const childLocs = report.entries.map((e) => e.loc).filter((l) => safeUrl(l) !== null)
    if (childLocs.length > opts.maxSitemaps) report.findings.push(finding('too-many-sitemaps', `index lists ${childLocs.length} sitemaps; only the first ${opts.maxSitemaps} were validated (raise --max-sitemaps)`))
    for (const loc of childLocs.slice(0, opts.maxSitemaps)) report.children.push(await validateSitemap(loc, opts, depth + 1))
  }

  if (opts.checkUrls > 0 && report.kind === 'urlset') {
    const doFetch = opts.fetch ?? fetch
    for (const e of report.entries.slice(0, opts.checkUrls)) {
      if (!safeUrl(e.loc)) continue
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
        let res: Response
        try {
          res = await doFetch(e.loc, { method: 'HEAD', headers: { 'user-agent': opts.userAgent, 'accept-language': NO_LANGUAGE }, signal: controller.signal, redirect: 'manual' })
        } finally {
          clearTimeout(timer)
        }
        if (res.status !== 200) report.findings.push(finding('url-not-ok', `${e.loc} returns HTTP ${res.status}${res.status >= 300 && res.status < 400 ? ` (redirects to ${res.headers.get('location')}) — list the final URL instead` : ''}`, e.loc))
      } catch (err) {
        report.findings.push(finding('url-not-ok', `${e.loc} could not be fetched: ${(err as Error).message}`, e.loc))
      }
    }
  }
  return report
}

/** Every finding in a report tree, with the sitemap URL each came from. */
export function allFindings(report: SitemapReport): Array<Finding & { sitemap: string }> {
  return [...report.findings.map((f) => ({ ...f, sitemap: report.url })), ...report.children.flatMap(allFindings)]
}

/** Total <url> entries across an index tree (children only for an index). */
export function totalUrls(report: SitemapReport): number {
  return report.kind === 'sitemapindex' ? report.children.reduce((n, c) => n + totalUrls(c), 0) : report.urlCount
}

/**
 * Turn a bare site URL into candidate sitemap URLs: robots.txt `Sitemap:` lines first, then /sitemap.xml.
 * Returns the input unchanged when it already looks like a sitemap file.
 */
export async function discoverSitemaps(input: string, opts: ValidateOptions = DEFAULT_OPTIONS): Promise<string[]> {
  const u = safeUrl(withScheme(input))
  if (!u) return [input]
  if (/\.(xml|gz|txt)$/i.test(u.pathname) || u.pathname.includes('sitemap')) return [u.toString()]
  const robots = await fetchSitemapText(`${u.origin}/robots.txt`, opts)
  const fromRobots: string[] = []
  if (robots.status === 200 && robots.body) {
    for (const line of robots.body.toString('utf8').split(/\r?\n/)) {
      const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line)
      if (m) fromRobots.push(m[1])
    }
  }
  return fromRobots.length > 0 ? [...new Set(fromRobots)] : [`${u.origin}/sitemap.xml`]
}
