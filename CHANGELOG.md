# Changelog

## 1.1.3 (2026-12-28)

- No language is asked for. Node adds `accept-language: *` to every request, and some sites cannot read it:
  rhs.org.uk answers that with 404 on every page.

## 1.1.2 (2026-12-26)

- Numeric entities are read. ASP.NET sites write the plus sign in a date as `&#x2B;`, and every
  such `lastmod` was reported as invalid. An address with `&#038;` was asked for as it stood.

## 1.1.1 (2026-12-25)

- `localhost:3000` and private addresses without a scheme are tried over http.
  They were tried over https, which a development server rarely has.
- An address in quotes or <angle brackets>, or with a slip in `https://`, is read.

## 1.1.0 (2026-12-25)

- Reads text sitemaps (one URL per line), which Google accepts. They were
  reported as `not-xml`.
- Reads tags with a prefix, such as the `<ns0:urlset>` Python's ElementTree
  writes. They were reported as `wrong-root`.

## 1.0.2 (2026-12-24)

- No longer stops with `ERR_ASSERTION` when a host answers the sitemap or
  robots.txt with a large redirect and then closes the connection.

## 1.0.1 — 2026-10-06

- Fixed: a sitemap that starts with an `<?xml-stylesheet ...?>` processing
  instruction (Yoast, Rank Math and most WordPress sitemaps do) was reported
  as `wrong-root: root element is <?xml-stylesheet>`. Processing instructions
  are now skipped when locating the root element.
- When the sitemap URL redirects (`/sitemap.xml` to `/sitemap_index.xml` is the
  common case) the report records `redirectedTo` and the CLI prints it beside
  the requested URL.

## 1.0.0 — 2026-09-29

Initial release.

- `sitemap-validator <url>`: a sitemap URL, or a site URL (discovers the
  sitemap from robots.txt `Sitemap:` lines, else `/sitemap.xml`).
- Validates `<urlset>` and `<sitemapindex>` (children fetched and validated,
  `--max-sitemaps`), gzip transparently, against the sitemaps.org protocol
  and the 50,000-URL / 50 MB limits.
- Findings: `not-found`, `fetch-error`, `not-xml` (with an HTML-page hint),
  `wrong-root`, `missing-namespace`, `empty`, `too-many-urls`, `too-large`,
  `invalid-loc`, `cross-host-loc`, `duplicate-loc`, `invalid-lastmod`,
  `future-lastmod`, `invalid-changefreq`, `invalid-priority`,
  `too-many-sitemaps`, and with `--check-urls N`, `url-not-ok` for listed
  URLs that do not return 200.
- `--fail-on error|warning|none`, `--json`.
