// 서비스 편집 폼용 도우미: 편집하기 쉬운 형태로 채우고, 저장 전에 쓸모없는 값을 걷어 낸다.

import type { Service, ServiceKind } from './types'
import { CAPTURE_KINDS, JAVA_KINDS, MAIN_CLASS_KINDS, MAVEN_KINDS, NODE_KINDS } from './types'

const BLOCKS = ['npm', 'node', 'gradle', 'maven', 'jar', 'shell', 'spring'] as const

const BLOCKS_BY_KIND: Record<ServiceKind, readonly string[]> = {
  npm: ['npm'],
  node: ['node'],
  'gradle-boot': ['gradle', 'spring'],
  gradle: ['gradle'],
  'maven-boot': ['maven', 'spring'],
  maven: ['maven'],
  jar: ['jar', 'spring'],
  shell: ['shell'],
  'java-main': BLOCKS,
}

const JVM_ARG_KINDS: ServiceKind[] = ['gradle-boot', 'gradle', 'maven-boot', 'jar', 'java-main']
const ARG_KINDS: ServiceKind[] = ['npm', 'node', 'gradle-boot', 'gradle', 'maven-boot', 'jar', 'java-main']

export function usesJvmArgs(kind: ServiceKind) {
  return JVM_ARG_KINDS.includes(kind)
}

export function usesArgs(kind: ServiceKind) {
  return ARG_KINDS.includes(kind)
}

/** 한글 깨짐 방지 옵션을 넣는 타입 (Java) */
export function usesUtf8Inject(kind: ServiceKind) {
  return ['gradle-boot', 'maven-boot', 'jar', 'gradle', 'java-main'].includes(kind)
}

/** 컬러 로그 강제 옵션을 넣는 타입 */
export function usesColorInject(kind: ServiceKind) {
  return ['npm', 'node', 'gradle-boot', 'maven-boot', 'maven'].includes(kind)
}

/** 폼에서 바로 바인딩할 수 있도록 하위 객체를 모두 만들어 둔다. */
export function normalizeForEdit(src: Service): Service {
  const s: Service = structuredClone(src)
  s.env ??= {}
  s.runtime ??= {}
  s.spring ??= {}
  s.npm ??= { script: '' }
  s.npm.packageManager ??= 'npm'
  s.node ??= { entry: '' }
  s.gradle ??= {}
  s.maven ??= {}
  s.jar ??= { path: '' }
  s.shell ??= { command: '' }
  s.shell.shell ??= 'cmd'
  s.encoding ??= 'auto'
  s.inject ??= {}
  s.readiness ??= {}
  s.dependsOn ??= []
  s.debug ??= {}
  s.capture ??= {}
  s.javaMain ??= {}
  s.javaMain.source ??= 'gradle'
  s.javaMain.rebuild ??= 'auto'
  return s
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function prune(obj: Record<string, unknown>) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') delete obj[k]
    else if (Array.isArray(v)) {
      const arr = v.filter((x) => x !== '' && x !== null && x !== undefined)
      if (arr.length === 0) delete obj[k]
      else obj[k] = arr
    } else if (isPlainObject(v)) {
      prune(v)
      if (Object.keys(v).length === 0) delete obj[k]
    }
  }
}

/** 저장할 형태로 정리한다: 현재 타입과 관계없는 블록과 빈 값을 지운다. 알 수 없는 필드는 그대로 둔다. */
export function cleanForSave(src: Service): Service {
  const s = structuredClone(src) as Service & Record<string, unknown>
  const allowed = BLOCKS_BY_KIND[s.type] ?? BLOCKS
  for (const b of BLOCKS) if (!allowed.includes(b)) delete s[b]
  if (s.type !== 'gradle' && s.gradle) delete s.gradle.tasks
  if (s.gradle && s.gradle.daemon !== true) delete s.gradle.daemon
  if (s.type !== 'maven' && s.maven) delete s.maven.goals
  if (s.npm?.packageManager === 'npm') delete s.npm.packageManager
  if (s.shell?.shell === 'cmd') delete s.shell.shell
  if (!usesJvmArgs(s.type)) delete s.jvmArgs
  if (!usesArgs(s.type)) delete s.args
  if (s.runtime) {
    if (!JAVA_KINDS.includes(s.type)) delete s.runtime.jdk
    if (!NODE_KINDS.includes(s.type)) delete s.runtime.node
    if (!MAVEN_KINDS.includes(s.type)) delete s.runtime.maven
  }
  if (!MAIN_CLASS_KINDS.includes(s.type)) delete s.mainClass
  if (s.inject) {
    // 기본값(켜짐)은 저장하지 않는다
    if (s.inject.utf8 !== false) delete s.inject.utf8
    if (s.inject.color !== false) delete s.inject.color
  }
  if (s.readiness && s.readiness.disabled !== true) delete s.readiness.disabled
  if (s.type !== 'java-main') delete s.javaMain
  else if (s.javaMain) {
    if (s.javaMain.source === 'gradle') delete s.javaMain.source
    if (s.javaMain.rebuild === 'auto') delete s.javaMain.rebuild
    if (s.javaMain.source !== 'manual') delete s.javaMain.classpath
  }
  if (s.debug && s.debug.suspend !== true) delete s.debug.suspend
  if (!CAPTURE_KINDS.includes(s.type)) delete s.capture
  else if (s.capture) {
    if (s.capture.enabled !== false) delete s.capture.enabled
    // v0.1.16에서 쓰던 값. 이제 서버가 연 포트를 직접 찾는다
    delete s.capture.port
  }
  if (s.dependsOn) s.dependsOn = s.dependsOn.filter((d) => d !== s.id)
  if (s.encoding === 'auto') delete s.encoding
  if (typeof s.name === 'string') s.name = s.name.trim() || '이름 없음'
  // id·name·type은 비어 있지 않으므로 prune에서 지워지지 않는다 (키 순서도 유지된다).
  prune(s)
  return s
}
