// 호출: 로그에 찍힌 요청 주소는 머리글이 아니라 '호출' 탭에 모이고, 기록을 켜면 입력·결과를 보고 그대로 다시 호출한다.
// Gradle 대신 gradlew.bat이 Node 서버를 띄운다 (--server.port를 Spring Boot처럼 따른다).
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createSuite, sleep, slash } from './lib.mjs'

const t = createSuite('calls')
const { check } = t
const PORT = await new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address()
    s.close(() => resolve(port))
  })
})
const proj = t.path('shop')
fs.mkdirSync(proj, { recursive: true })
fs.writeFileSync(path.join(proj, 'gradlew.bat'), '@node "%~dp0server.js" %*\r\n')
fs.writeFileSync(
  path.join(proj, 'server.js'),
  `const http = require('http')
const port = Number(/--server\\.port=(\\d+)/.exec(process.argv.join(' '))?.[1] ?? ${PORT})
http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d)).on('end', () => {
    const url = new URL(req.url, 'http://localhost')
    const send = (code, value, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify(value))
      console.log(\`>>> StopWatch 'http://localhost:${PORT}\${url.pathname}': running time = 5 ns\`)
    }
    if (url.pathname === '/app.css') return res.writeHead(200, { 'Content-Type': 'text/css' }).end('a{}')
    if (url.pathname === '/api/auth/login') return send(200, { ok: true }, { 'Set-Cookie': 'SID=top-secret-1' })
    // 로그인과 본문이 없으면 500 (주소만 열어서는 의미가 없는 요청)
    if (url.pathname === '/api/auth/refresh') {
      const sid = /SID=(\\S+)/.exec(req.headers.cookie ?? '')?.[1]
      if (req.method !== 'POST' || !sid || !body) return send(500, { message: '500 INTERNAL_SERVER_ERROR' })
      return send(200, { user: JSON.parse(body).user, page: url.searchParams.get('page'), sid: sid.length, port })
    }
    send(200, { path: url.pathname, port })
  })
}).listen(port, () => console.log('Started ShopApplication in 0.1 seconds'))
`,
)
t.writeSettings()
t.writeWorkspace({ services: [{ id: 'api', name: 'api', type: 'gradle-boot', cwd: slash(proj) }] })

const call = (p, init) => fetch(`http://localhost:${PORT}${p}`, { ...init, headers: { ...init?.headers } })
const app = await t.launch()
check('앱 시작', await app.waitFor(app.ui(`document.querySelectorAll('.list .row').length >= 1`), 30000))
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

// ── 기록하지 않을 때: 로그에 찍힌 주소 ──
await app.invoke('service_start', { id: 'api' })
check('서비스 시작', await app.waitFor(running, 20000))
const paths = ['refresh', 'relate', 'passwdVrfc', 'login2', 'logout', 'session', 'token', 'user'].map((n) => `/api/auth/${n}`)
for (const p of paths) await call(p)
await app.clickButton('호출', '.tabs button')
check('로그에 찍힌 요청 주소는 호출 탭에 (최근이 위)', await app.waitFor(async () => (await rows()).length === paths.length), JSON.stringify((await rows())[0]))
check('로그 호출이라고 표시', (await rows()).every((r) => r.tag === '로그'))
const links = await app.evaluate(`[...document.querySelectorAll('.head .port')].map(b => b.textContent.trim())`)
check('머리글에는 서버 주소 하나만', links.length === 1 && links[0] === `:${PORT}`, links.join(' '))
const [title, buttons] = [await app.rect('.head .title'), await app.rect('.head .buttons')]
check('머리글이 중지·재시작 버튼과 겹치지 않음', title.r <= buttons.l && buttons.r <= (await app.evaluate('innerWidth')), `${title.r} <= ${buttons.l}`)
await openCall('—', '/api/auth/refresh')
check('입력·결과가 없다고 안내', await app.waitFor(async () => (await text('.view .out')).includes('콘솔 로그에서 찾은 주소라')))
await app.shot('calls-01-log.png')

// ── 기록 켜기 ──
const pid0 = (await app.statusOf('api')).pid
check('기록 켜고 재시작', await app.clickButton('기록 켜고 재시작', '.note button'))
const capturing = async () => (await app.invoke('calls_list', { id: 'api' })).capturing === PORT
check('원래 포트로 기록 시작', await app.waitFor(async () => (await running()) && (await app.statusOf('api')).pid !== pid0 && (await capturing()), 20000))
const saved = t.readWorkspace().services[0].capture
check('감지한 포트를 함께 저장', saved?.enabled === true && saved?.port === PORT, JSON.stringify(saved))
const inner = (await (await call('/api/where?x=1')).json()).port
check('서버는 안쪽 포트에서 실행', inner !== PORT, `${PORT} → ${inner}`)
const v6 = await fetch(`http://[::1]:${PORT}/api/v6`).then((r) => r.status, (e) => String(e.cause?.code ?? e))
check('IPv6(::1)로도 받음', v6 === 200, String(v6))

await call('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"a"}' })
await call('/app.css')
await call('/api/auth/refresh?page=1', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'SID=top-secret-1' }, body: JSON.stringify({ user: '홍길동' }) })
check('입력·결과를 기록', await app.waitFor(async () => (await rows())[0]?.path === '/api/auth/refresh?page=1'), JSON.stringify((await rows())[0]))
const recorded = (await rows()).filter((r) => !r.tag)
check('정적 파일은 빼고, 로그 주소와 겹치지 않음', recorded.length === 4 && !recorded.some((r) => r.path.includes('.css')) && (await rows()).length === paths.length + 4, String((await rows()).length))
await openCall('POST', '/api/auth/refresh?page=1')
await app.waitFor(async () => (await text('.view .out h4 .status')) === '200')
const body = () => app.evaluate(`document.querySelector('.view textarea')?.value ?? ''`)
check('입력 표시: 파라미터·본문', (await app.evaluate(`[...document.querySelectorAll('.in .params input')].map(i => i.value).join('=')`)) === 'page=1' && (await body()).includes('홍길동'), await body())
check('결과 표시: 상태·본문', (await text('.view .out pre')).includes('"user": "홍길동"'), await text('.view .out pre'))
await app.evaluate(`document.querySelectorAll('.view details').forEach(d => (d.open = true))`)
const hidden = await text('.view .in .headers')
check('로그인 정보는 가림', hidden.includes('••••') && !hidden.includes('top-secret-1'))
await app.shot('calls-02-recorded.png')

// ── 다시 호출 ──
await app.clickButton('다시 호출', '.line button')
check('다시 호출: 같은 입력으로 정상 결과', await app.waitFor(async () => (await rows())[0]?.tag === '다시 호출' && (await rows())[0]?.status === '200'), JSON.stringify((await rows())[0]))
check('다시 호출한 결과 표시', await app.waitFor(async () => (await text('.view .out pre')).includes('"user": "홍길동"')))
await setValue('.in .params input[aria-label="파라미터 값"]', '한 2')
await setValue('.view textarea', '{"user":"김철수"}')
await app.waitFor(async () => (await text('.view .opts')).includes('고친 내용으로'))
await app.clickButton('다시 호출', '.line button')
check('파라미터·본문을 고쳐 호출', await app.waitFor(async () => /"user": "김철수", "page": "한 2"/.test(await text('.view .out pre'))), await text('.view .out pre'))
// 로그에서 찾은 주소도 최근 로그인 정보를 넣어 호출할 수 있다
await openCall('—', '/api/auth/refresh')
await app.waitFor(async () => (await text('.view .out')).includes('콘솔 로그에서'))
await app.evaluate(`(() => { const s = document.querySelector('.line select'); s.value = 'POST'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
await app.waitFor(app.ui(`!!document.querySelector('.view textarea')`))
await setValue('.view textarea', '{"user":"로그"}')
await app.clickButton('다시 호출', '.line button')
check('로그 주소를 채워서 호출 (최근 로그인 정보)', await app.waitFor(async () => (await text('.view .out pre')).includes('"user": "로그"')), await text('.view .out pre'))

// ── 100건까지, 재시작, 끄기 ──
await Promise.all(Array.from({ length: 120 }, (_, i) => call(`/api/many/${i}`)))
check('최근 100건만', await app.waitFor(async () => (await rows()).length === 100), String((await rows()).length))
const pid1 = (await app.statusOf('api')).pid
await app.invoke('service_restart', { id: 'api' })
check('재시작해도 이어서 기록', await app.waitFor(async () => (await running()) && (await app.statusOf('api')).pid !== pid1 && (await capturing()), 20000))
check('재시작 뒤에도 원래 포트로 응답', (await call('/api/again')).status === 200)
// 기록이 시작된 것을 화면은 조금 늦게(50ms 묶음) 알게 되므로 버튼이 나오면 누른다
await app.waitFor(() => app.clickButton('끄기', '.bar button'))
check('끄면 재시작하라고 안내', await app.waitFor(async () => (await text('.note')).includes('기록을 껐습니다')))
const pid2 = (await app.statusOf('api')).pid
await app.clickButton('재시작', '.note button')
await app.waitFor(async () => (await running()) && (await app.statusOf('api')).pid !== pid2, 20000)
check('끄고 재시작하면 서버가 원래 포트를 직접 엶', (await (await call('/api/where')).json()).port === PORT)

// ── 기록은 파일로 남지 않는다 ──
await sleep(300)
const files = fs.readdirSync(t.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
const leaked = files.filter((f) => fs.readFileSync(path.join(f.parentPath, f.name)).includes('top-secret-1'))
check('로그인 정보가 설정·로그 파일에 없음', files.length > 0 && leaked.length === 0, `${files.length}개 확인`)

await app.quit()
check('앱을 끄면 포트도 닫힘', await call('/').then(() => false, () => true))
await t.finish()
