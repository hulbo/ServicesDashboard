// 가져오기: IntelliJ에서 한 번도 실행하지 않은 테스트 클래스도 후보가 된다 (클래스 옆 실행 버튼과 같은 구성).
// 최근에 고친 파일이 위, 목록 찾기, 같은 테스트를 실행하는 서비스 표시, 가져온 뒤 새 클래스를 만들고 다시 스캔.
// 가짜 Gradle 프로젝트를 만들어 스캔만 한다 (Gradle을 실행하지는 않는다).
import fs from 'node:fs'
import path from 'node:path'
import { createSuite, sleep, slash } from './lib.mjs'

const t = createSuite('import')
const { check } = t
const proj = t.path('shop')
const write = (rel, text, daysAgo = 0) => {
  const p = path.join(proj, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text)
  if (daysAgo) {
    const when = new Date(Date.now() - daysAgo * 86_400_000)
    fs.utimesSync(p, when, when)
  }
}
const mig = 'apps/api/src/test/java/com/example/mig'
const testClass = (name, body = '@Test void run() {}') => `package com.example.mig;\n\n@SpringBootTest\npublic class ${name} {\n  ${body}\n}\n`
write('settings.gradle', "rootProject.name = 'shop'\ninclude 'apps:api'\n")
write('gradlew.bat', '')
write('apps/api/build.gradle', '')
write(`${mig}/NewMigTest.java`, testClass('NewMigTest'))
write(`${mig}/HandTest.java`, testClass('HandTest'), 2)
write(`${mig}/OldMigTest.java`, testClass('OldMigTest'), 20)
write(`${mig}/CoveredTest.java`, testClass('CoveredTest'), 1)
write(`${mig}/BaseMigTest.java`, 'package com.example.mig;\npublic abstract class BaseMigTest { @Test void x() {} }\n')
write('apps/api/src/test/java/com/example/TestConfig.java', 'package com.example;\n@TestConfiguration\npublic class TestConfig {}\n')
// IntelliJ에서 한 번 실행해 생긴 구성 → 테스트 클래스 쪽에 겹쳐 나오지 않는다
write(
  '.run/covered.run.xml',
  `<component name="ProjectRunConfigurationManager"><configuration name="covered" type="GradleRunConfiguration" factoryName="Gradle">
  <ExternalSystemSettings>
    <option name="externalProjectPath" value="$PROJECT_DIR$" />
    <option name="taskNames"><list><option value=":apps:api:test" /><option value="--tests" /><option value="&quot;com.example.mig.CoveredTest&quot;" /></list></option>
  </ExternalSystemSettings>
</configuration></component>`,
)
// 복합 구성 → 실행 프리셋 후보
write('.run/all.run.xml', '<component name="ProjectRunConfigurationManager"><configuration name="all" type="CompoundRunConfigurationType"><toRun name="covered" type="GradleRunConfiguration" /></configuration></component>')

t.writeSettings()
// 직접 만들어 둔, 같은 테스트를 실행하는 서비스
t.writeWorkspace({
  services: [{ id: 'hand', name: '손으로 만든 이관', type: 'gradle', cwd: slash(proj), gradle: { tasks: [':apps:api:test', '--tests', 'com.example.mig.HandTest'] } }],
})

const app = await t.launch()
check('앱 시작', await app.waitFor(app.ui(`document.querySelectorAll('.list .row').length >= 1`), 30000))

/** 가져오기 화면에서 프로젝트 폴더를 스캔한다 */
const scan = async () => {
  await app.evaluate(`(() => {
    const i = document.querySelector('.pick input.path')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(slash(proj))})
    i.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await app.clickButton('스캔', '.pick button')
  return app.waitFor(app.ui(`[...document.querySelectorAll('.list-head')].some(h => h.textContent.includes('테스트 클래스'))`), 15000)
}
/** 화면의 테스트 클래스 묶음 */
const testRows = () =>
  app.evaluate(`(() => {
    const sec = [...document.querySelectorAll('section.list')].find(s => s.querySelector('.list-head')?.textContent.includes('테스트 클래스'))
    if (!sec) return []
    return [...sec.querySelectorAll('.cand')].map(c => ({
      name: c.querySelector('input.name').value,
      checked: c.querySelector('input[type=checkbox]').checked,
      badges: [...c.querySelectorAll('.badge')].map(b => b.textContent.trim()),
      when: c.querySelector('.when')?.textContent.trim() ?? '',
      cmd: c.querySelector('.cmd')?.textContent.trim() ?? '',
    }))
  })()`)
const setQuery = (q) =>
  app.evaluate(`(() => {
    const i = document.querySelector('.find .query')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(q)})
    i.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
const footer = () => app.evaluate(`document.querySelector('footer.actions .muted')?.textContent.trim() ?? ''`)

check('가져오기 열기', await app.clickTool('가져오기'))
check('스캔하면 테스트 클래스 묶음', await scan())
let rows = await testRows()
check(
  '최근에 고친 파일이 위 (추상 클래스·@TestConfiguration·IntelliJ 구성이 있는 테스트는 빠짐)',
  JSON.stringify(rows.map((r) => r.name)) === JSON.stringify(['NewMigTest', 'HandTest', 'OldMigTest']),
  rows.map((r) => r.name).join(', '),
)
const byName = (n) => rows.find((r) => r.name === n) ?? {}
check('IntelliJ 구성은 그대로', await app.evaluate(`[...document.querySelectorAll('.cand input.name')].some(i => i.value === 'covered')`))
// 처음에는 아무것도 고르지 않는다 (IntelliJ 구성·프리셋 포함): 필요한 것만 골라 더하면 된다
const checkedCount = () => app.evaluate(`[...document.querySelectorAll('.cand input[type=checkbox]')].filter(b => b.checked).length`)
check('프리셋 후보도 있음', await app.evaluate(`[...document.querySelectorAll('.cand .pname')].some(p => p.textContent.trim() === 'all')`))
check('처음에는 아무것도 선택 안 됨', rows.every((r) => !r.checked) && (await checkedCount()) === 0, `체크 ${await checkedCount()}개`)
check('아래 표시 0개 선택 · 가져오기 버튼 꺼짐', (await footer()).startsWith('0개 선택') && (await app.evaluate(`[...document.querySelectorAll('footer.actions button')].find(b => b.textContent.includes('가져오기'))?.disabled === true`)), await footer())
check('실행 명령: :apps:api:test --tests 클래스', byName('NewMigTest').cmd?.includes(':apps:api:test --tests com.example.mig.NewMigTest'), byName('NewMigTest').cmd)
check('고친 때 표시', byName('NewMigTest').when === '방금' && byName('HandTest').when === '2일 전' && byName('OldMigTest').when === '20일 전', rows.map((r) => r.when).join(', '))
check('같은 테스트를 실행하는 서비스가 있으면 표시', byName('HandTest').badges?.includes('같은 테스트 있음') && !byName('NewMigTest').badges?.includes('같은 테스트 있음'), JSON.stringify(byName('HandTest').badges))
await app.shot('import-01-tests.png')

// 목록 찾기 (IntelliJ 구성 하나를 골라 둔 채로)
await app.evaluate(`[...document.querySelectorAll('.cand')].find(c => c.querySelector('input.name')?.value === 'covered')?.querySelector('input[type=checkbox]').click()`)
await setQuery('newmig')
await sleep(200)
rows = await testRows()
check('찾기: 맞는 후보만', rows.length === 1 && rows[0].name === 'NewMigTest', rows.map((r) => r.name).join(', '))
check('찾기: 다른 묶음은 가려짐', !(await app.evaluate(`[...document.querySelectorAll('.cand input.name')].some(i => i.value === 'covered')`)))
check('찾기: 가려진 선택을 알림', (await footer()).includes('찾기에 가려진 1개 포함'), await footer())
await setQuery('apps/api oldmig')
await sleep(200)
rows = await testRows()
check('찾기: 띄어 쓰면 모두 포함 (경로 + 이름)', rows.length === 1 && rows[0].name === 'OldMigTest', rows.map((r) => r.name).join(', '))

// NewMigTest 하나만 가져오기
await setQuery('')
await sleep(200)
await app.evaluate(`(() => {
  for (const c of document.querySelectorAll('.cand')) {
    const box = c.querySelector('input[type=checkbox]')
    const want = c.querySelector('input.name')?.value === 'NewMigTest'
    if (box && !box.disabled && box.checked !== want) box.click()
  }
})()`)
await sleep(200)
check('하나만 선택', (await footer()).startsWith('1개 선택'), await footer())
check('가져오기', await app.clickButton('1개 가져오기'))
const imported = await app.waitFor(async () => (await app.invoke('workspace_get')).workspace.services.some((s) => s.name === 'NewMigTest'), 8000)
check('워크스페이스에 들어감', imported)
const svc = (await app.invoke('workspace_get')).workspace.services.find((s) => s.name === 'NewMigTest')
check('Gradle 테스트 구성으로', svc?.type === 'gradle' && JSON.stringify(svc.gradle?.tasks) === JSON.stringify([':apps:api:test', '--tests', 'com.example.mig.NewMigTest']), JSON.stringify(svc?.gradle))
check('출처는 테스트 클래스', svc?.source?.kind === 'test' && svc.source.origin === `${mig}/NewMigTest.java`, JSON.stringify(svc?.source))
check('작업 디렉터리는 프로젝트 변수', /^\$\{var:[A-Z_]+\}$/.test(svc?.cwd ?? ''), svc?.cwd)

// 새 테스트 클래스를 만들고 다시 스캔하면 바로 보인다
write(`${mig}/BrandNewTest.java`, testClass('BrandNewTest'))
check('가져오기 다시 열기', await app.clickTool('가져오기'))
check('다시 스캔', await scan())
rows = await testRows()
check('새로 만든 클래스가 맨 위', rows[0]?.name === 'BrandNewTest', rows.map((r) => r.name).join(', '))
check('가져온 클래스는 "이미 있음"', rows.find((r) => r.name === 'NewMigTest')?.badges.some((b) => b.startsWith('이미 있음')))
await app.shot('import-02-rescan.png')

await t.finish()
