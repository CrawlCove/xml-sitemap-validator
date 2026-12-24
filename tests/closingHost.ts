import { spawn, type ChildProcess } from 'node:child_process'

/**
 * A raw socket server in its own process: every answer is large, says
 * "Connection: close" and hangs up after the last byte. undici throws outside
 * any promise when such a body is left unread. An in-process server does not show it.
 * /robots.txt and /sitemap.xml redirect to /real/...; those answer 200.
 */
const HOST = `
const text = { '/real/robots.txt': 'User-agent: *\\nDisallow: /x\\n', '/real/sitemap.xml': '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://example.com/</loc></url></urlset>' }
require('node:net').createServer((socket) => {
  socket.on('error', () => {})
  socket.once('data', (data) => {
    const path = data.toString().split(' ')[1]
    const real = path.startsWith('/real')
    const status = real ? '200 OK' : '301 Moved Permanently\\r\\nLocation: /real' + path
    const body = real ? text[path] || '' : 'x'.repeat(100000)
    socket.write('HTTP/1.1 ' + status + '\\r\\nConnection: close\\r\\nContent-Type: ' + (path.endsWith('xml') ? 'application/xml' : 'text/plain') + '\\r\\nContent-Length: ' + body.length + '\\r\\n\\r\\n')
    socket.write(body)
    socket.end()
  })
}).listen(0, '127.0.0.1', function () { console.log(this.address().port) })
`

export async function closingHost(): Promise<{ base: string; stop: () => void }> {
  const host: ChildProcess = spawn(process.execPath, ['-e', HOST], { stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise<string>((resolve) => host.stdout?.once('data', (d) => resolve(String(d).trim())))
  return { base: `http://127.0.0.1:${port}`, stop: () => host.kill() }
}

/** Long enough for undici to notice the hang-up. */
export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))
