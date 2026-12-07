/**
 * Screenshot harness: serves the plugin's client bundle next to a tiny page and
 * proxies the plugin's API to the running Harness, so headless Chrome renders the
 * real panel against live data.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const UPSTREAM = process.env.UPSTREAM || 'http://127.0.0.1:5000'
const ROOT = process.env.SHOT_ROOT || path.join(here, 'shots')
const PORT = Number(process.env.PORT || 8901)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname.startsWith('/ashare-radar/api/')) {
    const target = UPSTREAM + url.pathname + url.search
    fetch(target)
      .then(async response => {
        const body = await response.text()
        res.writeHead(response.status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(body)
      })
      .catch(error => {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      })
    return
  }
  // The page loads the plugin bundle from the package root.
  const file =
    url.pathname === '/client.js'
      ? path.join(here, '..', 'client.js')
      : path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname)
  if (!file.startsWith(ROOT) && !file.startsWith(path.join(here, '..'))) {
    res.writeHead(403)
    res.end('no')
    return
  }
  try {
    const body = fs.readFileSync(file)
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('missing ' + file + ' (start with UPSTREAM=http://127.0.0.1:<gui-port> node tools/shot-server.mjs)')
  }
})

server.listen(PORT, '127.0.0.1', () => console.log('shot server on http://127.0.0.1:' + PORT))
