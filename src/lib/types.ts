// 백엔드(Rust) 모델과 1:1로 맞춘 타입. src-tauri/src/model.rs 참고.

export type EnvMap = Record<string, string>

export type ServiceKind =
  | 'npm'
  | 'node'
  | 'gradle-boot'
  | 'maven-boot'
  | 'java-main'
  | 'jar'
  | 'gradle'
  | 'maven'
  | 'shell'

export type OutputEncoding = 'auto' | 'utf-8' | 'cp949'
export type ClasspathSource = 'gradle' | 'maven' | 'manual'
export type RebuildPolicy = 'auto' | 'always' | 'never'

export interface Preset {
  id: string
  name: string
  services: string[]
  [extra: string]: unknown
}
export type PackageManager = 'npm' | 'yarn' | 'pnpm'
export type ShellKind = 'cmd' | 'powershell' | 'pwsh' | 'bash'

export interface Group {
  id: string
  name: string
  env?: EnvMap
  [extra: string]: unknown
}

export interface Service {
  id: string
  name: string
  group?: string
  type: ServiceKind
  cwd?: string
  env?: EnvMap
  envFiles?: string[]
  jvmArgs?: string[]
  args?: string[]
  mainClass?: string
  runtime?: { jdk?: string; node?: string; maven?: string; [extra: string]: unknown }
  inject?: { utf8?: boolean; color?: boolean; [extra: string]: unknown }
  readiness?: { logPattern?: string; httpUrl?: string; timeoutSecs?: number; disabled?: boolean; [extra: string]: unknown }
  dependsOn?: string[]
  autoRestart?: { maxRetries?: number; delaySecs?: number; [extra: string]: unknown }
  debug?: { port?: number; suspend?: boolean; [extra: string]: unknown }
  /** HTTP 호출의 입력·결과 기록 (Spring Boot) */
  /** 호출의 입력·결과 기록. enabled가 false일 때만 끈다 */
  capture?: { enabled?: boolean; [extra: string]: unknown }
  javaMain?: { source?: ClasspathSource; module?: string; classpath?: string[]; rebuild?: RebuildPolicy; [extra: string]: unknown }
  spring?: { profiles?: string[]; [extra: string]: unknown }
  npm?: { script: string; packageManager?: PackageManager; [extra: string]: unknown }
  node?: { entry: string; nodeArgs?: string[]; [extra: string]: unknown }
  gradle?: { project?: string; tasks?: string[]; options?: string[]; daemon?: boolean; [extra: string]: unknown }
  maven?: { module?: string; goals?: string[]; options?: string[]; [extra: string]: unknown }
  jar?: { path: string; [extra: string]: unknown }
  shell?: { command: string; shell?: ShellKind; [extra: string]: unknown }
  ports?: number[]
  encoding?: OutputEncoding
  notes?: string
  source?: ServiceSource
  [extra: string]: unknown
}

/** 가져온 서비스의 원본 정보 (다시 가져오기에 쓴다) */
export interface ServiceSource {
  kind: SourceKind
  root: string
  key: string
  origin: string
}

export type SourceKind = 'intellij' | 'npm' | 'gradle' | 'maven' | 'vscode' | 'shared' | 'test'

export interface PresetCandidate {
  key: string
  name: string
  origin: string
  members: string[]
  missing: string[]
}

export interface Candidate {
  key: string
  source: SourceKind
  origin: string
  group: string | null
  service: Service
  scripts: string[]
  profiles: string[]
  warnings: string[]
  recommended: boolean
  command: string | null
  commandError: string | null
  /** 원본 파일을 마지막으로 고친 때 (Unix ms, 테스트 클래스 후보) */
  modified?: number
}

export interface ScanResult {
  root: string
  suggestedVar: string
  candidates: Candidate[]
  presets: PresetCandidate[]
  warnings: string[]
}

export type RuntimeKind = 'jdk' | 'node' | 'maven'

export interface RuntimeInfo {
  kind: RuntimeKind
  path: string
  version: string
  major: string
  vendor: string | null
  source: string
}

export const SOURCE_LABELS: Record<SourceKind, string> = {
  shared: '프로젝트 공유 파일',
  intellij: 'IntelliJ 실행 구성',
  vscode: 'VS Code launch.json',
  npm: 'npm 스크립트',
  gradle: 'Spring Boot (Gradle)',
  maven: 'Spring Boot (Maven)',
  test: '테스트 클래스',
}

export interface Workspace {
  $schema?: string
  name: string
  variables?: EnvMap
  env?: EnvMap
  groups: Group[]
  services: Service[]
  presets?: Preset[]
  [extra: string]: unknown
}

export interface WorkspaceInfo {
  workspace: Workspace
  path: string
}

export interface AppInfo {
  version: string
  configDir: string
  workspacePath: string
}

export type RunState = 'stopped' | 'waiting' | 'starting' | 'running' | 'stopping' | 'exited' | 'failed'

export interface ServiceStatus {
  id: string
  state: RunState
  pid: number | null
  exitCode: number | null
  startedAt: number | null
  endedAt: number | null
  runId: number
  command: string | null
  error: string | null
  ports: number[]
  urls: string[]
  readyAt: number | null
  debugPort: number | null
}

export interface PortOwner {
  port: number
  pid: number
  name: string
  serviceId: string | null
}

export interface AppSettings {
  currentWorkspace: string
  closeToTray: boolean
  notifications: boolean
  logFiles: { enabled: boolean; retentionDays: number }
  /** 직접 시작·재시작할 때 이전 실행의 콘솔 로그를 지운다 */
  clearConsoleOnStart: boolean
  fonts: FontSettings
  /** 앱을 켤 때(그리고 몇 시간마다) 새 버전이 있는지 확인 */
  autoUpdateCheck: boolean
}

/** 새 버전 정보 */
export interface UpdateInfo {
  version: string
  currentVersion: string
  /** 릴리스 노트 */
  notes: string | null
}

/** 업데이트 받는 중 진행률 (바이트) */
export interface UpdateProgress {
  downloaded: number
  total: number | null
}

/** 화면·콘솔 글꼴. 이름이 비어 있으면 기본 글꼴 */
export interface FontSettings {
  ui: string
  mono: string
  /** 콘솔 글자 크기(px) */
  consoleSize: number
}

/** 설치된 글꼴 패밀리 */
export interface FontFamily {
  /** CSS font-family에 쓰는 이름 */
  name: string
  /** 한국어 이름 (있으면) */
  local?: string
  /** 고정폭 글꼴 */
  mono: boolean
}

export const STREAM_OUT = 0
export const STREAM_ERR = 1
export const STREAM_SYS = 2

export interface LogLine {
  seq: number
  ts: number
  stream: number
  text: string
}

export interface LogBatch {
  id: string
  /** 콘솔을 비우고 이 줄들부터 다시 보여 줄 것 (새로 시작) */
  reset?: boolean
  lines: LogLine[]
}

// ---------- 최근 HTTP 호출 (src-tauri/src/calls.rs)

/** captured: 지나가는 요청을 기록, log: 콘솔 로그에 찍힌 주소, replay: 여기서 다시 호출 */
export type CallSource = 'captured' | 'log' | 'replay'
export type HeaderPair = [string, string]

export interface CallSummary {
  id: number
  at: number
  source: CallSource
  method: string | null
  /** 경로와 쿼리 (`/api/users?page=1`) */
  target: string
  port: number
  status: number | null
  durationMs: number | null
  error: string | null
}

export interface BodyView {
  /** 글자로 보여 줄 수 없으면(이미지 등) null */
  text: string | null
  size: number
  /** 커서 앞부분만 보관함 */
  truncated: boolean
}

export interface CallDetail extends CallSummary {
  reqHeaders: HeaderPair[]
  reqBody: BodyView
  resHeaders: HeaderPair[]
  resBody: BodyView
}

export interface CallList {
  /** 최근 호출이 앞 */
  calls: CallSummary[]
  /** 지금 입력·결과를 기록하고 있는 포트 */
  capturing: number[]
  /** 기록하려 했지만 하지 못하는 이유. restart면 재시작하면 기록할 수 있다 */
  blocked: { message: string; restart: boolean } | null
}

export interface SendRequest {
  from: number | null
  port: number
  method: string
  target: string
  headers: HeaderPair[]
  /** null이면 `from` 호출의 본문을 그대로 보낸다 */
  body: string | null
  /** 가장 최근에 기록한 호출의 로그인 정보로 바꿔 보낸다 */
  freshAuth: boolean
}

export interface LaunchPreview {
  command: string
  cwd: string
  env: EnvMap
}

export interface StartError {
  id: string
  name: string
  error: string
}

export const KIND_LABELS: Record<ServiceKind, string> = {
  npm: 'npm 스크립트',
  node: 'Node 스크립트',
  'gradle-boot': 'Spring Boot (Gradle)',
  'maven-boot': 'Spring Boot (Maven)',
  'java-main': 'Java 메인 클래스 (빠른 기동)',
  jar: '실행 jar',
  gradle: 'Gradle 태스크',
  maven: 'Maven 골',
  shell: '셸 명령',
}

export const JAVA_KINDS: ServiceKind[] = ['gradle-boot', 'maven-boot', 'java-main', 'jar', 'gradle', 'maven']
export const SPRING_KINDS: ServiceKind[] = ['gradle-boot', 'maven-boot', 'jar']
/** 호출의 입력·결과를 기록할 수 있는 타입 (백엔드 Service::can_capture와 같다) */
export const CAPTURE_KINDS: ServiceKind[] = ['gradle-boot', 'maven-boot', 'java-main', 'jar']
export const NODE_KINDS: ServiceKind[] = ['npm', 'node']
export const MAVEN_KINDS: ServiceKind[] = ['maven-boot', 'maven']
export const MAIN_CLASS_KINDS: ServiceKind[] = ['gradle-boot', 'maven-boot', 'java-main']
/** 디버그로 시작할 수 있는 타입 */
export const DEBUG_KINDS: ServiceKind[] = ['gradle-boot', 'maven-boot', 'java-main', 'jar', 'gradle', 'maven', 'npm', 'node']

/** 타입별 기본 준비 감지 (백엔드 watch.rs와 같은 내용을 사람이 읽기 쉽게) */
export const DEFAULT_READY_HINT: Partial<Record<ServiceKind, string>> = {
  'gradle-boot': 'Started … in N seconds (Spring Boot)',
  'maven-boot': 'Started … in N seconds (Spring Boot)',
  'java-main': 'Started … in N seconds (Spring Boot)',
  jar: 'Started … in N seconds (Spring Boot)',
  npm: 'Local: http://…, ready in, compiled successfully, listening on … 등',
  node: 'Local: http://…, ready in, compiled successfully, listening on … 등',
}

export const STATE_LABELS: Record<RunState, string> = {
  stopped: '중지됨',
  waiting: '대기 중',
  starting: '시작 중',
  running: '실행 중',
  stopping: '중지 중',
  exited: '종료됨',
  failed: '실패',
}

export function isActive(state: RunState | undefined): boolean {
  return state === 'running' || state === 'starting' || state === 'stopping' || state === 'waiting'
}

// ---------- git 브랜치 (src-tauri/src/git.rs, commands.rs)

/** 서비스가 쓰는 git 저장소 하나 */
export interface GitRepo {
  /** 작업 트리 루트 */
  root: string
  /** 같은 경로의 워크스페이스 변수 이름, 없으면 폴더 이름 */
  name: string
  branch: string | null
  /** detached HEAD일 때 짧은 커밋 해시 */
  commit: string | null
  /** 이 저장소 안에서 실행하는 서비스 */
  services: string[]
}

export interface LocalBranch {
  name: string
  upstream: string | null
}

export interface BranchInfo {
  root: string
  head: { branch: string | null; commit: string | null }
  /** 최근 커밋 순 */
  locals: LocalBranch[]
  /** 로컬 브랜치가 없는 원격 브랜치 */
  remotes: string[]
  /** 커밋하지 않은 변경 (`git status --porcelain` 줄) */
  changes: string[]
  ahead: number | null
  behind: number | null
}

export interface SwitchResult {
  branch: string
  /** 전환하려고 중지한 서비스 */
  stopped: string[]
  restarted: boolean
  warnings: string[]
}
