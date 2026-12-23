// Run manually on an interactive Windows desktop with Chrome or Edge as default.
// Default mode opens one local tab. Discovery inspects browser tab titles locally.
// --probe only measures discovery. Never print unrelated titles or page text.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const { randomUUID } = require('node:crypto')

const root = path.join(__dirname, '..', 'crates', 'laji-tools', 'computer_use')
const read = name => fs.readFileSync(path.join(root, name), 'utf8')
const host = Buffer.from(read('windows-host.ps1'), 'utf16le').toString('base64')
const source = Buffer.from(read('windows.cs') + '\n' + read('windows-glow.cs')).toString('base64')

async function withDriver(scope, test) {
  const env = { ...process.env }
  if (scope) env.LAJI_CU_TEST_WINDOW = scope
  const ps = spawn(path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-MTA', '-EncodedCommand', host],
    { env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: ps.stdout })[Symbol.asyncIterator]()
  const timeout = setTimeout(() => ps.kill(), 30000)
  let id = 0
  try {
    ps.stdin.write(source + '\n')
    await test(async (op, args = {}) => {
      ps.stdin.write(JSON.stringify({ id: ++id, op, ...args }) + '\n')
      const line = await lines.next()
      assert(!line.done, 'driver exited or timed out')
      const reply = JSON.parse(line.value)
      assert.equal(reply.id, id)
      if (!reply.ok) throw Error(reply.error)
      return reply.data
    })
  } finally {
    clearTimeout(timeout)
    ps.stdin.end()
  }
}

async function main() {
  assert.equal(process.platform, 'win32')
  assert(!process.env.LAJI_CU_TEST_WINDOW, 'start outside an existing isolated run')
  // Only aggregate counters leave the probe. No focus, navigation, frames or input.
  if (process.argv.includes('--probe')) {
    const app = process.argv.includes('--edge') ? 'msedge' : 'chrome'
    return withDriver(null, async call => {
      await call('status')
      const samples = []
      let fixture = 0
      let expected = process.env.LAJI_CU_FIXTURE_TITLE
      if (!expected && process.argv.includes('--pin-fixture')) {
        const { titles } = await call('discover_tabs', { app })
        expected = titles.find(t => /^CU-[a-f0-9-]{36}$/i.test(t))
        assert(expected, 'no local fixture to pin')
      }
      if (expected) assert(/^CU-[a-f0-9-]{36}$/i.test(expected), 'expected a fixture identifier')
      for (let i = 0; i < 20; i++) {
        const start = performance.now()
        const { titles } = await call('discover_tabs', { app })
        samples.push(Math.ceil(performance.now() - start))
        assert(titles.length > 0, 'no browser tabs exposed by UI Automation')
        if (expected ? titles.filter(t => t === expected).length === 1
          : titles.some(t => /^CU-[a-f0-9-]{36}$/i.test(t))) fixture++
      }
      samples.sort((a, b) => a - b)
      console.log({ app, samples: samples.length, fixture, exact: !!expected, medianMs: samples[9], p95Ms: samples[18], maxMs: samples[19] })
      if (expected) {
        assert(fixture >= 19, 'fixture discovery below 95%')
        assert(samples[18] <= 500, 'tab discovery p95 exceeded 500 ms')
      }
    })
  }
  const title = 'CU-' + randomUUID()
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<title>' + title + '</title><button>Check Window</button><input aria-label="Check Field">')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    let scope
    await withDriver(null, async call => {
      const url = 'http://127.0.0.1:' + server.address().port + '/'
      const opened = await call('open', { app: url })
      assert.equal(opened.target_frontmost, true)
      assert(['chrome', 'msedge'].includes(opened.front_app), 'Chrome or Edge required')
      const app = opened.front_app
      for (let i = 0; i < 8; i++) {
        await delay(180)
        const frame = await call('frame', { app, navigation: true, include_ui: true, max_edge: 480 })
        assert.equal(frame.pid, opened.front_pid)
        assert.equal(frame.window, opened.front_window)
        assert.equal(frame.frontmost, true)
        if (!frame.window_title.includes(title)) continue
        const page = await call('read', { app, window: frame.window })
        if (!page.text.includes('Check Window') || page.web_ax_fields < 1) continue
        const inventory = await call('discover_tabs', { app })
        assert(inventory.titles.includes(title))
        await assert.rejects(call('write', { action: 'switch_tab', app, text: title.slice(0, -1) }),
          /E_TAB_NOT_FOUND/)
        await call('write', { action: 'switch_tab', app, text: title.toLowerCase() })
        assert.equal((await call('frame', { app, max_edge: 480 })).window, frame.window)
        await assert.rejects(call('write', { action: 'focus', app, existing_tab: title + '-missing' }),
          /不存在|不可读取/)
        await call('write', { action: 'focus', app, existing_tab: title })
        const bound = await call('frame', { app, max_edge: 480 })
        assert.equal(bound.window, frame.window)
        assert(bound.window_title.includes(title))
        if (app === 'chrome') scope = [frame.pid, frame.window, frame.window_title].join(':')
        console.log(app, title, 'foreground, window, title, button and edit verified')
        return
      }
      assert.fail('fixture title and controls were not observed')
    })
    if (scope) await withDriver(scope, async call => {
      assert.equal((await call('status')).restricted, true)
      assert((await call('read')).window_title.includes(title))
      await assert.rejects(call('read', { window: 0 }), /E_TARGET_MISMATCH/)
      await assert.rejects(call('discover_tabs', { app: 'chrome' }), /E_TARGET_MISMATCH/)
      await assert.rejects(call('list_apps'), /E_TARGET_MISMATCH/)
      await assert.rejects(call('write', { action: 'click_at' }), /E_TARGET_MISMATCH/)
      console.log('isolated read and rejection checks passed')
    })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
