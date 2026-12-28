// 백엔드 호출 계층.
// Tauri 앱 안에서는 Rust 명령을 호출하고, 일반 브라우저(개발 미리보기)에서는 가짜 백엔드를 쓴다.

import type {
  AppInfo,
  BranchInfo,
  CallDetail,
  CallList,
  GitRepo,
  LaunchPreview,
  LogBatch,
  LogLine,
  AppSettings,
  FontFamily,
  PortOwner,
  RuntimeInfo,
  ScanResult,
  SendRequest,
  Service,
  ServiceStatus,
  StartError,
  SwitchResult,
  UpdateInfo,
  UpdateProgress,
  Workspace,
  WorkspaceInfo,
} from './types'

export interface Backend {
  readonly isMock: boolean
  appInfo(): Promise<AppInfo>
  getWorkspace(): Promise<WorkspaceInfo>
  reloadWorkspace(): Promise<WorkspaceInfo>
  saveWorkspace(ws: Workspace): Promise<Workspace>
  statuses(): Promise<ServiceStatus[]>
  /** 의존 순서대로 시작한다 (바로 돌아오고, 실패는 onStartError로 온다) */
  start(id: string, debug?: boolean): Promise<void>
  stop(id: string): Promise<void>
  restart(id: string, debug?: boolean): Promise<void>
  startGroup(id: string): Promise<void>
  startPreset(id: string): Promise<void>
  stopPreset(id: string): Promise<void>
  projectExport(root: string): Promise<string>
  onStartError(cb: (e: StartError) => void): Promise<() => void>
  stopGroup(id: string): Promise<void>
  stopAll(): Promise<void>
  getLogs(id: string): Promise<LogLine[]>
  clearLogs(id: string): Promise<void>
  /** 최근 HTTP 호출 목록 */
  calls(id: string): Promise<CallList>
  /** 호출 하나의 입력과 결과 */
  callDetail(id: string, call: number): Promise<CallDetail>
  /** 고친 내용으로 다시 호출하고 그 입력과 결과를 돌려준다 */
  callSend(id: string, request: SendRequest): Promise<CallDetail>
  clearCalls(id: string): Promise<void>
  /** 최근 호출이 바뀐 서비스 ID들 */
  onCalls(cb: (ids: string[]) => void): Promise<() => void>
  preview(service: Service): Promise<LaunchPreview>
  scanProject(root: string): Promise<ScanResult>
  detectRuntimes(refresh: boolean): Promise<RuntimeInfo[]>
  portsCheck(id: string): Promise<PortOwner[]>
  processKill(pid: number): Promise<void>
  settingsGet(): Promise<AppSettings>
  settingsSave(settings: AppSettings): Promise<AppSettings>
  /** 설치된 글꼴 목록 */
  systemFonts(): Promise<FontFamily[]>
  logsExport(id: string, path: string): Promise<number>
  logsDir(id: string): Promise<string>
  pickSaveFile(defaultName: string): Promise<string | null>
  openPath(path: string): Promise<void>
  openUrl(url: string): Promise<void>
  pickFolder(defaultPath?: string): Promise<string | null>
  pickFile(defaultPath?: string, extensions?: string[]): Promise<string | null>
  confirm(message: string, title?: string): Promise<boolean>
  onState(cb: (s: ServiceStatus) => void): Promise<() => void>
  onLogs(cb: (b: LogBatch[]) => void): Promise<() => void>
  /** 서비스가 쓰는 git 저장소와 현재 브랜치 (가벼워서 자주 불러도 된다) */
  gitRepos(): Promise<GitRepo[]>
  gitBranches(root: string): Promise<BranchInfo>
  gitFetch(root: string): Promise<void>
  /** 실행 중인 서비스를 멈추고 전환한 뒤(선택하면 pull) 다시 시작한다 */
  gitSwitch(root: string, branch: string, pull: boolean, restart: boolean): Promise<SwitchResult>
  /** 새 버전이 있으면 그 정보, 최신이면 null */
  updateCheck(): Promise<UpdateInfo | null>
  /** 설치본을 받고 서명을 검증한다 */
  updateDownload(): Promise<void>
  /** 실행 중인 서비스를 멈추고 설치를 시작한다 (성공하면 앱이 끝나고 다시 켜진다) */
  updateInstall(): Promise<void>
  onUpdateProgress(cb: (p: UpdateProgress) => void): Promise<() => void>
  /** 앱을 `--update`로 실행했으면(바탕화면의 '업데이트' 바로가기) true. 한 번 가져가면 지워진다. */
  updateTakeRequest(): Promise<boolean>
  /** 이미 떠 있는 앱을 `--update`로 다시 실행했을 때 */
  onUpdateRequested(cb: () => void): Promise<() => void>
}

export function errorMessage(e: unknown): string {
  if (typeof e === 'string') return e
  if (e instanceof Error) return e.message
  return JSON.stringify(e)
}

async function createTauriBackend(): Promise<Backend> {
  const { invoke } = await import('@tauri-apps/api/core')
  const { listen } = await import('@tauri-apps/api/event')
  const dialog = await import('@tauri-apps/plugin-dialog')

  const call = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    try {
      return await invoke<T>(cmd, args)
    } catch (e) {
      throw new Error(errorMessage(e))
    }
  }

  return {
    isMock: false,
    appInfo: () => call('app_info'),
    getWorkspace: () => call('workspace_get'),
    reloadWorkspace: () => call('workspace_reload'),
    saveWorkspace: (workspace) => call('workspace_save', { workspace }),
    statuses: () => call('service_statuses'),
    start: (id, debug) => call('service_start', { id, debug: !!debug }),
    stop: (id) => call('service_stop', { id }),
    restart: (id, debug) => call('service_restart', { id, debug: !!debug }),
    startGroup: (id) => call('group_start', { id }),
    startPreset: (id) => call('preset_start', { id }),
    stopPreset: (id) => call('preset_stop', { id }),
    projectExport: (root) => call('project_export', { root }),
    onStartError: (cb) => listen<StartError>('service://start-error', (e) => cb(e.payload)),
    stopGroup: (id) => call('group_stop', { id }),
    stopAll: () => call('stop_all'),
    getLogs: (id) => call('logs_get', { id }),
    clearLogs: (id) => call('logs_clear', { id }),
    calls: (id) => call('calls_list', { id }),
    callDetail: (id, callId) => call('call_detail', { id, call: callId }),
    callSend: (id, request) => call('call_send', { id, request }),
    clearCalls: (id) => call('calls_clear', { id }),
    onCalls: (cb) => listen<string[]>('service://calls', (e) => cb(e.payload)),
    preview: (service) => call('launch_preview', { service }),
    scanProject: (root) => call('project_scan', { root }),
    detectRuntimes: (refresh) => call('runtimes_detect', { refresh }),
    portsCheck: (id) => call('ports_check', { id }),
    processKill: (pid) => call('process_kill', { pid }),
    settingsGet: () => call('settings_get'),
    settingsSave: (settings) => call('settings_save', { settings }),
    systemFonts: () => call('system_fonts'),
    logsExport: (id, path) => call('logs_export', { id, path }),
    logsDir: (id) => call('logs_dir', { id }),
    async pickSaveFile(defaultName) {
      const r = await dialog.save({ defaultPath: defaultName, filters: [{ name: '로그', extensions: ['log', 'txt'] }] })
      return typeof r === 'string' ? r : null
    },
    openPath: (path) => call('open_path', { path }),
    openUrl: (url) => call('open_url', { url }),
    async pickFolder(defaultPath) {
      const r = await dialog.open({ directory: true, multiple: false, defaultPath: defaultPath || undefined })
      return typeof r === 'string' ? r : null
    },
    async pickFile(defaultPath, extensions) {
      const r = await dialog.open({
        directory: false,
        multiple: false,
        defaultPath: defaultPath || undefined,
        filters: extensions?.length ? [{ name: extensions.join(', '), extensions }] : undefined,
      })
      return typeof r === 'string' ? r : null
    },
    confirm: (message, title) =>
      dialog.ask(message, { title: title ?? 'Services Dashboard', kind: 'warning', okLabel: '확인', cancelLabel: '취소' }),
    onState: (cb) => listen<ServiceStatus>('service://state', (e) => cb(e.payload)),
    onLogs: (cb) => listen<LogBatch[]>('service://logs', (e) => cb(e.payload)),
    gitRepos: () => call('git_repos'),
    gitBranches: (root) => call('git_branches', { root }),
    gitFetch: (root) => call('git_fetch', { root }),
    gitSwitch: (root, branch, pull, restart) => call('git_switch', { root, branch, pull, restart }),
    updateCheck: () => call('update_check'),
    updateDownload: () => call('update_download'),
    updateInstall: () => call('update_install'),
    onUpdateProgress: (cb) => listen<UpdateProgress>('update://progress', (e) => cb(e.payload)),
    updateTakeRequest: () => call('update_take_request'),
    onUpdateRequested: (cb) => listen('update://requested', () => cb()),
  }
}

export function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export async function createBackend(): Promise<Backend> {
  if (inTauri()) return createTauriBackend()
  const { createMockBackend } = await import('./mock')
  return createMockBackend()
}
