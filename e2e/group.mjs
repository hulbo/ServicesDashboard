// 그룹·프리셋 화면: 열 때 실행 중인 서비스가 있으면 '통합 로그' 탭부터, 없으면 서비스 목록 탭부터.
// 열어 둔 뒤 서비스를 시작·중지해도 탭은 그대로다.
import { createSuite, sleep } from './lib.mjs'

const t = createSuite('group')
const keep = (msg) => ({ command: `node -e "console.log('${msg}'); setInterval(() => {}, 1000)"` })
t.writeSettings()
t.writeWorkspace({
  groups: [
    { id: 'g1', name: 'server' },
    { id: 'g2', name: 'batch' },
  ],
  services: [
    { id: 'api', name: 'api', group: 'g1', type: 'shell', shell: keep('api up') },
    { id: 'web', name: 'web', group: 'g1', type: 'shell', shell: keep('web up') },
    { id: 'job', name: 'job', group: 'g2', type: 'shell', shell: keep('job up') },
  ],
  presets: [{ id: 'p1', name: '오전 작업', services: ['api', 'job'] }],
})
const { check } = t

const app = await t.launch()
/** 지금 고른 탭의 글자 */
const activeTab = () => app.evaluate(`document.querySelector('.tabs button.active')?.textContent.trim() ?? ''`)
const openRow = async (name) => {
  await app.clickRow(name)
  await app.waitFor(app.ui(`!!document.querySelector('.tabs button.active')`), 3000)
  await sleep(200)
  return activeTab()
}
const running = async (n) => app.waitFor(async () => (await app.invoke('service_statuses')).filter((s) => s.state === 'running').length === n, 15000)

check('앱 시작', await app.waitFor(app.ui(`document.querySelectorAll('.list .row').length >= 5`), 30000))

// 1) 실행 중인 서비스가 없으면 서비스 목록부터
let tab = await openRow('server')
check('그룹: 실행 중인 서비스 없음 → 서비스·설정 탭', tab === '서비스·설정', tab)

// 2) 열어 둔 채 시작해도 탭은 그대로
await app.clickButton('전체 시작', '.head .btn')
check('그룹 전체 시작', await running(2))
check('열어 둔 동안 시작해도 탭 그대로', (await activeTab()) === '서비스·설정', await activeTab())

// 3) 다른 화면에 갔다가 다시 열면 통합 로그부터
tab = await openRow('job')
tab = await openRow('server')
check('그룹: 실행 중인 서비스 있음 → 통합 로그 탭', tab === '통합 로그', tab)
check('통합 로그에 실행 중인 서비스 줄', await app.waitFor(app.ui(`(document.querySelector('.merged')?.textContent ?? '').includes('api up')`), 5000))
await app.shot('group-01-merged.png')

// 4) 그룹에서 그룹으로 바로 옮겨도 그 그룹 기준으로
tab = await openRow('batch')
check('다른 그룹(실행 없음)으로 옮기면 서비스·설정 탭', tab === '서비스·설정', tab)
tab = await openRow('server')
check('다시 실행 중인 그룹으로 옮기면 통합 로그 탭', tab === '통합 로그', tab)

// 5) 프리셋도 같은 규칙 (api가 실행 중)
tab = await openRow('오전 작업')
check('프리셋: 실행 중인 서비스 있음 → 통합 로그 탭', tab === '통합 로그', tab)

// 6) 모두 멈추면 다시 서비스 목록부터
await app.invoke('stop_all')
check('모두 중지', await running(0))
tab = await openRow('server')
check('모두 멈춘 뒤 그룹 → 서비스·설정 탭', tab === '서비스·설정', tab)
tab = await openRow('오전 작업')
check('모두 멈춘 뒤 프리셋 → 서비스 탭', tab !== '통합 로그' && tab !== '', tab)

await t.finish()
