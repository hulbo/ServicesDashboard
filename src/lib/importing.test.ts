import { describe, expect, it } from 'vitest'
import { applyImport, importedKeys, initialItems, matchesQuery, mergeImported, modifiedLabel, testOwners, testTarget, uniqueName, withVar } from './importing'
import type { Candidate, ScanResult, Service, Workspace } from './types'

const root = 'C:/Project/shop'

function cand(key: string, service: Partial<Service>, extra: Partial<Candidate> = {}): Candidate {
  return {
    key,
    source: 'intellij',
    origin: '.run/x.run.xml',
    group: null,
    service: { id: '', name: 'svc', type: 'npm', source: { kind: 'intellij', root, key, origin: '.run/x.run.xml' }, ...service } as Service,
    scripts: [],
    profiles: [],
    warnings: [],
    recommended: true,
    command: null,
    commandError: null,
    ...extra,
  }
}

let seq = 0
const newId = (p: string) => `${p}-${++seq}`

describe('경로 → 변수', () => {
  it('root 아래 경로만 바꾼다 (대소문자·역슬래시 무시)', () => {
    expect(withVar('C:\\project\\SHOP\\front\\portal', root, 'SHOP')).toBe('${var:SHOP}/front/portal')
    expect(withVar('C:/Project/shop', root, 'SHOP')).toBe('${var:SHOP}')
    expect(withVar('C:/Project/shopping', root, 'SHOP')).toBe('C:/Project/shopping')
    expect(withVar(undefined, root, 'SHOP')).toBeUndefined()
  })
})

describe('applyImport', () => {
  const scan: ScanResult = {
    root,
    suggestedVar: 'SHOP',
    warnings: [],
    presets: [],
    candidates: [
      cand('a', { name: 'portal', cwd: `${root}/front/portal`, npm: { script: 'dev' } }, { group: 'npm', scripts: ['build', 'dev'] }),
      cand('b', { name: 'Api', type: 'gradle-boot', cwd: root, spring: { profiles: ['local'] } }, { group: 'server', profiles: ['local', 'prod'] }),
      cand('c', { name: 'Api', type: 'gradle-boot', cwd: root }, { group: 'server' }),
    ],
  }

  it('변수·그룹을 만들고 이름 충돌을 피한다', () => {
    const ws: Workspace = { name: 'w', groups: [{ id: 'g0', name: 'NPM' }], services: [] }
    const items = initialItems(scan)
    for (const i of items) i.selected = true
    items[1].profiles = 'prod, qa'
    items[0].script = 'build'
    const r = applyImport(ws, scan, items, 'SHOP', newId)
    expect(r.added).toHaveLength(3)
    expect(ws.variables).toEqual({ SHOP: root })
    // 이름이 같은 그룹(대소문자 무시)은 재사용, 없으면 새로 만든다
    expect(ws.groups.map((g) => g.name)).toEqual(['NPM', 'server'])
    const [portal, api, api2] = ws.services
    expect(portal.group).toBe('g0')
    expect(portal.cwd).toBe('${var:SHOP}/front/portal')
    expect(portal.npm?.script).toBe('build')
    expect(api.spring?.profiles).toEqual(['prod', 'qa'])
    expect(api2.name).toBe('Api (2)')
    expect(api.source?.key).toBe('b')
  })

  it('처음에는 아무것도 고르지 않는다 (추천 후보·새 후보도)', () => {
    const items = initialItems(scan)
    expect(scan.candidates.every((c) => c.recommended)).toBe(true)
    expect(items.map((i) => i.selected)).toEqual([false, false, false])
    // 이름·그룹·스크립트·프로파일은 후보 값으로 채운다
    expect(items.map((i) => [i.name, i.group, i.script ?? null, i.profiles ?? null])).toEqual([
      ['portal', 'npm', 'dev', null],
      ['Api', 'server', null, 'local'],
      ['Api', 'server', null, null],
    ])
  })

  it('고른 이미 가져온 후보는 기존 서비스를 갱신한다', () => {
    const ws: Workspace = {
      name: 'w',
      variables: { SHOP: 'c:\\project\\shop\\' },
      groups: [],
      services: [{ id: 'keep', name: '내 포털', type: 'npm', notes: '메모', ports: [3000], npm: { script: 'old' }, source: { kind: 'intellij', root, key: 'a', origin: '' } }],
    }
    const items = initialItems(scan)
    items[0].selected = true
    const r = applyImport(ws, scan, items, null, newId)
    expect(r).toEqual({ added: [], updated: ['keep'], presets: [] })
    const s = ws.services[0]
    expect(s.id).toBe('keep')
    expect(s.name).toBe('내 포털')
    expect(s.notes).toBe('메모')
    expect(s.ports).toEqual([3000])
    expect(s.npm?.script).toBe('dev') // IntelliJ 출처는 원본 스크립트로 갱신
    expect(s.cwd).toBe('${var:SHOP}/front/portal') // 같은 값의 기존 변수를 찾아 쓴다
  })
})

describe('이름이 같은 다른 프로젝트', () => {
  // 같은 저장소를 두 폴더에 받아 둔 경우: 구성 파일·후보 키가 같아도 다른 원본이다
  const other = 'C:/Project/shop_git'
  const scanOther: ScanResult = {
    root: other,
    suggestedVar: 'SHOP_GIT',
    warnings: [],
    presets: [{ key: 'p', name: '전체', origin: '', members: ['a'], missing: [] }],
    candidates: [
      cand('a', { name: 'Api', type: 'gradle-boot', cwd: other, source: { kind: 'intellij', root: other, key: 'a', origin: '.run/Api.run.xml' } }, { group: '개발' }),
    ],
  }
  const prod = (): Workspace => ({
    name: 'w',
    variables: { SHOP: root },
    groups: [{ id: 'g-prod', name: '운영' }],
    services: [{ id: 'prod-api', name: 'Api', type: 'gradle-boot', group: 'g-prod', cwd: '${var:SHOP}', source: { kind: 'intellij', root: 'c:\\project\\SHOP\\', key: 'a', origin: '.run/Api.run.xml' } }],
  })

  it('다른 폴더의 같은 구성은 이미 있음으로 보지 않고 새로 추가한다', () => {
    const ws = prod()
    expect(importedKeys(ws, root).has('a')).toBe(true) // 경로 표기(대소문자·역슬래시·끝 슬래시)는 무시
    expect(importedKeys(ws, other).size).toBe(0)
    const items = initialItems(scanOther)
    items[0].selected = true
    const r = applyImport(ws, scanOther, items, 'SHOP_GIT', newId, [{ preset: scanOther.presets[0], selected: true }])
    expect(r.updated).toEqual([])
    expect(r.added).toHaveLength(1)
    // 기존(운영) 서비스는 그대로
    expect(ws.services[0]).toEqual(prod().services[0])
    const added = ws.services[1]
    expect(added.name).toBe('Api (2)')
    expect(added.cwd).toBe('${var:SHOP_GIT}')
    expect(ws.groups.find((g) => g.id === added.group)?.name).toBe('개발')
    // 프리셋도 새로 가져온 서비스를 가리킨다
    expect(ws.presets?.[0].services).toEqual([added.id])
  })

  it('다시 가져오기는 고른 서비스만 갱신한다', () => {
    const ws = prod()
    ws.services.push({ ...structuredClone(ws.services[0]), id: 'copy', name: 'Api 복사본' })
    const scanSame: ScanResult = { ...scanOther, root, candidates: [cand('a', { name: 'Api', type: 'gradle-boot', cwd: `${root}/apps` })] }
    const r = applyImport(ws, scanSame, [{ candidate: scanSame.candidates[0], selected: true, name: 'Api 복사본', group: '', targetId: 'copy' }], null, newId)
    expect(r.updated).toEqual(['copy'])
    expect(ws.services.find((s) => s.id === 'copy')?.cwd).toBe('${var:SHOP}/apps')
    expect(ws.services.find((s) => s.id === 'prod-api')?.cwd).toBe('${var:SHOP}')
  })
})

describe('프리셋 가져오기', () => {
  it('후보 키를 새 서비스 ID로 바꿔 프리셋을 만든다', () => {
    const scan: ScanResult = {
      root,
      suggestedVar: 'SHOP',
      warnings: [],
      candidates: [cand('a', { name: 'web' }), cand('b', { name: 'api' })],
      presets: [{ key: 'p', name: '전체', origin: '', members: ['a', 'b', 'zz'], missing: [] }],
    }
    const ws: Workspace = { name: 'w', groups: [], services: [] }
    const items = initialItems(scan)
    items[0].selected = true
    const r = applyImport(ws, scan, items, null, newId, [{ preset: scan.presets[0], selected: true }])
    expect(r.presets).toEqual(['전체'])
    expect(ws.presets?.[0].services).toEqual([ws.services[0].id]) // 가져온 것만
  })
})

describe('mergeImported', () => {
  it('스캐너 출처는 사용자가 고른 스크립트·프로파일을 유지한다', () => {
    const existing: Service = { id: 'x', name: 'n', type: 'npm', npm: { script: 'serve' }, spring: { profiles: ['qa'] } }
    const fresh: Service = { id: '', name: 'm', type: 'npm', npm: { script: 'dev' }, source: { kind: 'npm', root, key: 'k', origin: '' } }
    const m = mergeImported(existing, fresh)
    expect(m.npm?.script).toBe('serve')
    expect(m.spring?.profiles).toEqual(['qa'])
    expect(m.source?.kind).toBe('npm')
  })

  it('uniqueName', () => {
    expect(uniqueName('a', new Set(['a', 'a (2)']))).toBe('a (3)')
    expect(uniqueName('b', new Set(['a']))).toBe('b')
  })
})

describe('테스트 클래스 후보', () => {
  const gradleTest = (tasks: string[], project?: string) => ({ id: 'x', name: 'x', type: 'gradle', gradle: { tasks, project } }) as Service

  it('IntelliJ 구성(따옴표 있음)과 소스에서 찾은 후보를 같은 테스트로 본다', () => {
    const fromIntellij = testTarget(gradleTest([':apps:api:test', '--tests', '"com.example.mig.MigTest"']))
    const scanned = testTarget(gradleTest([':apps:api:test', '--tests', 'com.example.mig.MigTest']))
    expect(fromIntellij).toBe('gradle-test|:apps:api|com.example.mig.MigTest')
    expect(scanned).toBe(fromIntellij)
    // 프로젝트 경로를 따로 적은 형태도 같다
    expect(testTarget(gradleTest(['test', '--tests', 'com.example.mig.MigTest'], ':apps:api'))).toBe(fromIntellij)
    expect(testTarget(gradleTest([':test', '--tests', 'RootTest']))).toBe('gradle-test||RootTest')
  })

  it('테스트 클래스 하나를 실행하는 구성만 대상이 있다', () => {
    expect(testTarget(gradleTest([':apps:api:build']))).toBeNull()
    expect(testTarget(gradleTest([':apps:api:test', '--tests', 'a.B', '--tests', 'a.C']))).toBeNull()
    expect(testTarget(gradleTest([':apps:api:clean', ':apps:api:test', '--tests', 'a.B']))).toBeNull()
    expect(testTarget({ id: 'x', name: 'x', type: 'npm' } as Service)).toBeNull()
    const mvn = { id: 'x', name: 'x', type: 'maven', maven: { module: 'batch', goals: ['test'], options: ['-Dtest=a.JobTest'] } } as Service
    expect(testTarget(mvn)).toBe('maven-test|batch|a.JobTest')
    expect(testTarget({ ...mvn, maven: { ...mvn.maven, goals: ['verify'] } })).toBeNull()
  })

  it('이 프로젝트에서 같은 테스트를 실행하는 서비스 이름 (다른 프로젝트에서 가져온 것은 빼고, 직접 만든 것은 넣는다)', () => {
    const ws = {
      id: 'w',
      name: 'w',
      groups: [],
      services: [
        { ...gradleTest([':apps:api:test', '--tests', '"a.MigTest"']), name: '이관', source: { kind: 'intellij', root: 'c:\\project\\shop\\', key: 'k', origin: '' } },
        { ...gradleTest([':apps:api:test', '--tests', 'a.OtherTest']), name: '다른 곳', source: { kind: 'intellij', root: 'C:/Project/other', key: 'k2', origin: '' } },
        { ...gradleTest([':apps:api:test', '--tests', 'a.HandTest']), name: '직접 만든 것' },
      ],
    } as unknown as Workspace
    const owners = testOwners(ws, root)
    expect(owners.get('gradle-test|:apps:api|a.MigTest')).toBe('이관')
    expect(owners.has('gradle-test|:apps:api|a.OtherTest')).toBe(false)
    expect(owners.get('gradle-test|:apps:api|a.HandTest')).toBe('직접 만든 것')
  })

  it('목록 찾기: 이름·출처·명령, 띄어 쓰면 모두 포함, 대소문자 무시', () => {
    const c = cand('test:gradle::apps:api#a.mig.MigOrdersTest', { name: 'MigOrdersTest', type: 'gradle' }, {
      source: 'test',
      origin: 'apps/api/src/test/java/a/mig/MigOrdersTest.java',
      command: 'gradlew.bat :apps:api:test --tests a.mig.MigOrdersTest',
    })
    const item = { candidate: c, selected: false, name: 'MigOrdersTest', group: '' }
    expect(matchesQuery(item, '')).toBe(true)
    expect(matchesQuery(item, 'orders')).toBe(true)
    expect(matchesQuery(item, 'apps/api mig')).toBe(true)
    expect(matchesQuery(item, ':apps:api:test')).toBe(true)
    expect(matchesQuery(item, 'orders users')).toBe(false)
    // 화면에서 바꾼 이름으로도 찾는다
    expect(matchesQuery({ ...item, name: '주문 이관' }, '주문')).toBe(true)
  })

  it('고친 때를 짧게', () => {
    const now = new Date(2026, 11, 10, 12, 0).getTime()
    expect(modifiedLabel(now - 20_000, now)).toBe('방금')
    expect(modifiedLabel(now - 12 * 60_000, now)).toBe('12분 전')
    expect(modifiedLabel(now - 3 * 3_600_000, now)).toBe('3시간 전')
    expect(modifiedLabel(now - 5 * 86_400_000, now)).toBe('5일 전')
    expect(modifiedLabel(new Date(2026, 10, 2, 9, 0).getTime(), now)).toBe('2026-11-02')
  })
})
