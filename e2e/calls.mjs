// 호출: 실행만 하면 서버로 온 요청의 입력·결과가 '호출' 탭에 남고, 고쳐서 다시 호출한다. 켜고 끄기는 재시작 없이 된다.
// 흔한 개발 구성을 흉내 낸다: 브라우저 → 프런트 개발 서버(front) → localhost → 백엔드(api).
//  - 백엔드는 자기 포트를 로그에 알리지 않고, 요청 로그에는 프런트의 포트가 찍힌다.
//  - 백엔드는 HTTP가 아닌 포트도 하나 연다 (클러스터 통신 같은 것).
// Gradle 대신 gradlew.bat이 Node 서버를 띄운다.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createSuite, sleep, slash } from './lib.mjs'

const t = createSuite('calls')
const { check } = t
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
const [PORT, FRONT, RAW] = [await freePort(), await freePort(), await freePort()]
const proj = t.path('shop')
fs.mkdirSync(proj, { recursive: true })
fs.writeFileSync(path.join(proj, 'gradlew.bat'), '@node "%~dp0server.js" %*\r\n')
fs.writeFileSync(
  path.join(proj, 'server.js'),
  `const http = require('http')
require('net').createServer((s) => s.on('error', () => {}).write('HELLO')).listen(${RAW})
http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d)).on('end', () => {
    const url = new URL(req.url, 'http://localhost')
    const send = (code, value, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify(value))
      console.log(\`>>> StopWatch 'http://localhost:${FRONT}\${url.pathname}': running time = 5 ns\`)
    }
    if (url.pathname === '/app.css') return res.writeHead(200, { 'Content-Type': 'text/css' }).end('a{}')
    if (url.pathname === '/api/auth/login') return send(200, { ok: true }, { 'Set-Cookie': 'SID=top-secret-1' })
    if (url.pathname === '/api/slow') return setTimeout(() => send(200, { slow: true }), 1500)
    // 로그인과 본문이 없으면 500 (주소만 열어서는 의미가 없는 요청)
    if (url.pathname === '/api/auth/refresh') {
      const sid = /SID=(\\S+)/.exec(req.headers.cookie ?? '')?.[1]
      if (req.method !== 'POST' || !sid || !body) return send(500, { message: '500 INTERNAL_SERVER_ERROR' })
      return send(200, { user: JSON.parse(body).user, page: url.searchParams.get('page'), sid: sid.length })
    }
    send(200, { path: url.pathname })
  })
}).listen(${PORT}, () => console.log('Started ShopApplication in 0.1 seconds'))
`,
)
fs.writeFileSync(
  path.join(proj, 'front.js'),
  `const http = require('http')
http.createServer((req, res) => {
  const up = http.request({ host: 'localhost', port: ${PORT}, method: req.method, path: req.url, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
  up.on('error', () => res.writeHead(502).end())
  req.pipe(up)
}).listen(${FRONT}, () => console.log('  Local:   http://localhost:${FRONT}/'))
`,
)
t.writeSettings()
t.writeWorkspace({
  services: [
    { id: 'api', name: 'api', type: 'gradle-boot', cwd: slash(proj) },
    { id: 'front', name: 'front', type: 'node', cwd: slash(proj), node: { entry: 'front.js' } },
  ],
})

const callAt = (port, p, init) => fetch(`http://localhost:${port}${p}`, { ...init, headers: { ...init?.headers } })
const call = (p, init) => callAt(FRONT, p, init)
const app = await t.launch()
check('앱 시작', await app.waitFor(app.ui(`document.querySelectorAll('.list .row').length >= 2`), 30000))
await app.clickRow('api')
const running = async () => (await app.statusOf('api')).state === 'running'
const rows = () =>
  app.evaluate(`[...document.querySelectorAll('.call-list .call')].map(r => ({
    method: r.querySelector('.method').textContent.trim(), path: r.querySelector('.path').textContent.trim(),
    status: r.querySelector('.status').textContent.trim(), tag: r.querySelector('.tag')?.textContent.trim() ?? '' }))`)
const text = (sel) => app.evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent.replace(/\\s+/g, ' ').trim() ?? ''`)
const openCall = (method, p) =>
  app.evaluate(`(() => {
    const r = [...document.querySelectorAll('.call-list .call')].find(r => r.querySelector('.method').textContent.trim() === ${JSON.stringify(method)} && r.querySelector('.path').textContent.trim() === ${JSON.stringify(p)})
    r?.click()
    return !!r
  })()`)
const setValue = (sel, value) =>
  app.evaluate(`(() => {
    const i = document.querySelector(${JSON.stringify(sel)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(i), 'value').set.call(i, ${JSON.stringify(value)})
    i.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)

const calls = () => app.invoke('calls_list', { id: 'api' })
const capturing = async () => (await calls()).capturing.includes(PORT)
const pid = async () => (await app.statusOf('api')).pid

// ── 설정 없이 실행만 한다 ──
await app.invoke('service_start', { id: 'front' })
await app.invoke('service_start', { id: 'api' })
check('서비스 시작', await app.waitFor(async () => (await running()) && (await app.statusOf('front')).state === 'running', 20000))
check('서버가 연 포트를 찾아 저절로 기록', await app.waitFor(capturing, 5000), JSON.stringify((await calls()).capturing))
await call('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"a"}' })
await call('/app.css')
await call('/api/auth/refresh?page=1', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'SID=top-secret-1' }, body: JSON.stringify({ user: '홍길동' }) })
await app.clickButton('호출', '.tabs button')
check('프런트를 거쳐 온 호출이 목록에', await app.waitFor(async () => (await rows())[0]?.path === '/api/auth/refresh?page=1'), JSON.stringify((await rows())[0]))
await sleep(400)
check('정적 파일은 빼고, 같은 호출의 로그 주소와 겹치지 않음', (await rows()).length === 2 && (await rows()).every((r) => !r.tag), JSON.stringify(await rows()))
check('안내 없이 기록 중 표시', (await text('.calls .bar .rec')) === '기록 중' && (await text('.note')) === '')
const links = await app.evaluate(`[...document.querySelectorAll('.head .port')].map(b => b.textContent.trim())`)
check('머리글에 서버의 진짜 포트', links[0] === `:${PORT}` && links.length <= 2, links.join(' '))
const [title, buttons] = [await app.rect('.head .title'), await app.rect('.head .buttons')]
check('머리글이 중지·재시작 버튼과 겹치지 않음', title.r <= buttons.l && buttons.r <= (await app.evaluate('innerWidth')), `${title.r} <= ${buttons.l}`)
const v6 = await fetch(`http://[::1]:${PORT}/api/v6`).then((r) => r.status, (e) => String(e.cause?.code ?? e))
check('IPv6(::1)로 온 호출도 기록', v6 === 200 && (await app.waitFor(async () => (await rows())[0]?.path === '/api/v6' && !(await rows())[0].tag)), String(v6))
const hello = await new Promise((resolve) => net.connect(RAW, '127.0.0.1').on('data', function (d) { this.destroy(); resolve(String(d)) }).on('error', (e) => resolve(e.code)))
check('HTTP가 아닌 포트도 그대로 통과', hello === 'HELLO', hello)

// ── 사용했던 입력이 채워진다 ──
await openCall('POST', '/api/auth/refresh?page=1')
await app.waitFor(async () => (await text('.view .out h4 .status')) === '200')
const body = () => app.evaluate(`document.querySelector('.view textarea')?.value ?? ''`)
check('사용한 파라미터·본문이 채워짐', (await app.evaluate(`[...document.querySelectorAll('.in .params input')].map(i => i.value).join('=')`)) === 'page=1' && (await body()).includes('홍길동'), await body())
check('결과 표시: 상태·본문', (await text('.view .out pre')).includes('"user": "홍길동"'), await text('.view .out pre'))
await app.evaluate(`document.querySelectorAll('.view details').forEach(d => (d.open = true))`)
const hidden = await text('.view .in .headers')
check('로그인 정보는 가림', hidden.includes('••••') && !hidden.includes('top-secret-1'))
await app.shot('calls-01-recorded.png')

// ── 다시 호출 ──
await app.clickButton('다시 호출', '.line button')
check('다시 호출: 같은 입력으로 정상 결과', await app.waitFor(async () => (await rows())[0]?.tag === '다시 호출' && (await rows())[0]?.status === '200'), JSON.stringify((await rows())[0]))
check('다시 호출한 결과 표시', await app.waitFor(async () => (await text('.view .out pre')).includes('"user": "홍길동"')))
await setValue('.in .params input[aria-label="파라미터 값"]', '한 2')
await setValue('.view textarea', '{"user":"김철수"}')
await app.waitFor(async () => (await text('.view .opts')).includes('고친 내용으로'))
await app.clickButton('다시 호출', '.line button')
check('파라미터·본문을 고쳐 호출', await app.waitFor(async () => /"user": "김철수", "page": "한 2"/.test(await text('.view .out pre'))), await text('.view .out pre'))
await sleep(400)
check('다시 호출은 한 줄로만 남음', (await rows()).length === 5, String((await rows()).length))

// ── 끄기: 재시작하지 않고, 처리 중인 요청도 끊지 않는다 ──
const pid0 = await pid()
const slow = call('/api/slow').then((r) => r.status, (e) => String(e))
await sleep(300)
await app.clickButton('끄기', '.bar button')
check('끄면 바로 기록을 멈춤', await app.waitFor(async () => (await calls()).capturing.length === 0 && (await text('.note')).includes('기록을 꺼 두어')))
check('처리 중이던 요청은 끝까지 처리', (await slow) === 200)
check('설정에 저장', t.readWorkspace().services[0].capture?.enabled === false, JSON.stringify(t.readWorkspace().services[0].capture))
check('꺼도 서버는 그대로 응답', (await call('/api/off', { headers: { Cookie: 'SID=top-secret-1' } })).status === 200 && (await callAt(PORT, '/api/off2')).status === 200 && (await pid()) === pid0)
check('꺼 두면 로그의 주소만', await app.waitFor(async () => (await rows()).filter((r) => r.tag === '로그' && r.path.startsWith('/api/off')).length === 2), JSON.stringify((await rows()).slice(0, 3)))
// 로그에서 찾은 주소(프런트 포트)도 최근 로그인 정보를 넣어 호출할 수 있다
await call('/api/auth/refresh')
await app.waitFor(async () => (await rows())[0]?.path === '/api/auth/refresh')
await openCall('—', '/api/auth/refresh')
check('입력·결과가 없다고 안내', await app.waitFor(async () => (await text('.view .out')).includes('콘솔 로그에서 찾은 주소라')))
await app.shot('calls-02-off.png')
await app.evaluate(`(() => { const s = document.querySelector('.line select'); s.value = 'POST'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
await app.waitFor(app.ui(`!!document.querySelector('.view textarea')`))
await setValue('.view textarea', '{"user":"로그"}')
await app.clickButton('다시 호출', '.line button')
check('로그 주소를 채워서 호출 (최근 로그인 정보)', await app.waitFor(async () => (await text('.view .out pre')).includes('"user": "로그"')), await text('.view .out pre'))

// ── 켜기: 역시 재시작 없이 ──
await app.clickButton('기록 켜기', '.note button')
check('켜면 재시작 없이 바로 기록', (await app.waitFor(capturing, 5000)) && (await pid()) === pid0 && t.readWorkspace().services[0].capture === undefined)
await call('/api/on?q=1')
check('다시 켠 뒤의 호출은 입력·결과가 남음', await app.waitFor(async () => (await rows())[0]?.path === '/api/on?q=1' && !(await rows())[0].tag), JSON.stringify((await rows())[0]))
// localhost를 거치지 않은 요청(다른 PC 등)은 서버로 바로 가고, 로그로만 보인다
const direct = await fetch(`http://127.0.0.3:${PORT}/api/direct`).then((r) => r.status, (e) => String(e.cause?.code ?? e))
check('localhost가 아닌 주소로도 접속됨', direct === 200 && (await app.waitFor(async () => (await rows())[0]?.path === '/api/direct' && (await rows())[0].tag === '로그')), `${direct} ${JSON.stringify((await rows())[0])}`)

// ── 100건까지, 재시작 ──
await Promise.all(Array.from({ length: 120 }, (_, i) => call(`/api/many/${i}`)))
check('최근 100건만', await app.waitFor(async () => (await rows()).length === 100), String((await rows()).length))
// 요청 로그에 찍힌 프런트의 포트를 자기 포트로 알면, 프런트가 켜져 있을 때 다시 시작하지 못한다
check('프런트 포트는 충돌로 보지 않음', !(await app.statusOf('api')).ports.includes(FRONT), JSON.stringify((await app.statusOf('api')).ports))
const restarted = await app.tryInvoke('service_restart', { id: 'api' })
check('프런트를 켜 둔 채 재시작해도 이어서 기록', restarted.ok && (await app.waitFor(async () => (await running()) && (await pid()) !== pid0 && (await capturing()), 20000)), restarted.e)
check('재시작 뒤에도 프런트를 거쳐 응답', (await call('/api/again')).status === 200 && (await app.statusOf('front')).state === 'running')

// ── 기록은 파일로 남지 않는다 ──
await sleep(300)
const files = fs.readdirSync(t.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
const leaked = files.filter((f) => fs.readFileSync(path.join(f.parentPath, f.name)).includes('top-secret-1'))
check('로그인 정보가 설정·로그 파일에 없음', files.length > 0 && leaked.length === 0, `${files.length}개 확인`)

await app.invoke('service_stop', { id: 'api' })
check('서비스를 멈추면 포트도 닫힘', await callAt(PORT, '/').then(() => false, () => true))
await app.quit()
await t.finish()
