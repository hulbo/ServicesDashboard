<script lang="ts">
  import { app } from '../state.svelte'
  import type { Service } from '../types'
  import { DEBUG_KINDS, KIND_LABELS, STATE_LABELS, isActive } from '../types'
  import { headLabel } from '../git'
  import CallsPanel from './CallsPanel.svelte'
  import ConsoleView from './ConsoleView.svelte'
  import ContextMenu from './ContextMenu.svelte'
  import Icon from './Icon.svelte'
  import ServiceForm from './ServiceForm.svelte'
  import StatusDot from './StatusDot.svelte'

  let { service }: { service: Service } = $props()

  const st = $derived(app.statuses[service.id])
  const runState = $derived(st?.state ?? 'stopped')
  const active = $derived(isActive(runState))
  const groupName = $derived(app.workspace.groups.find((g) => g.id === service.group)?.name)
  const repo = $derived(app.repoOf(service.id))

  function elapsed(from: number | null | undefined, to: number): string {
    if (!from) return ''
    const s = Math.max(0, Math.floor((to - from) / 1000))
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const sec = s % 60
    if (h) return `${h}시간 ${m}분`
    if (m) return `${m}분 ${sec}초`
    return `${sec}초`
  }

  /** 머리글에 바로 보여 줄 주소 수. 나머지는 '+N' 메뉴로 */
  const MAX_LINKS = 2

  /** 접속 주소: 실행 중이면 시작할 때 로그에 나온 URL, 아니면 설정한 포트 (요청 주소는 '호출' 탭에 모인다) */
  const links = $derived.by(() => {
    if (active && st?.urls?.length) return st.urls.map((u) => ({ url: u, label: u.replace(/^https?:\/\/localhost/, '').replace(/\/$/, '') || u }))
    return (service.ports ?? []).map((p) => ({ url: `http://localhost:${p}/`, label: `:${p}` }))
  })

  let more = $state<{ x: number; y: number } | null>(null)

  const detail = $derived.by(() => {
    if (!st) return ''
    if (runState === 'waiting') {
      const deps = (service.dependsOn ?? []).filter((d) => app.statuses[d]?.state !== 'running').map((d) => app.serviceName(d))
      return deps.length ? `의존 서비스 대기: ${deps.join(', ')}` : '시작 순서 대기'
    }
    if (runState === 'starting') return `PID ${st.pid ?? '-'} · 준비 대기 ${elapsed(st.startedAt, app.now)}`
    if (runState === 'running' || runState === 'stopping') {
      const boot = st.readyAt && st.startedAt && st.readyAt > st.startedAt ? ` · 기동 ${((st.readyAt - st.startedAt) / 1000).toFixed(1)}초` : ''
      return `PID ${st.pid ?? '-'} · ${elapsed(st.startedAt, app.now)}${boot}`
    }
    if (runState === 'failed' && st.exitCode !== null) return `종료 코드 ${st.exitCode}`
    if (runState === 'failed' && st.error) return st.error
    return ''
  })
</script>

<div class="detail">
  <header class="head">
    <div class="title">
      <StatusDot state={runState} size={10} />
      <h2 title={service.name}>{service.name}</h2>
      <span class="state st-{runState}">{STATE_LABELS[runState]}</span>
      {#if detail}<span class="sub" title={detail}>{detail}</span>{/if}
      {#if active && st?.debugPort}
        <span class="debug" title="IDE에서 Remote JVM Debug(Java) 또는 Attach(Node)로 127.0.0.1:{st.debugPort}에 연결하세요"><Icon name="bug" size={12} /> 디버그 :{st.debugPort}</span>
      {/if}
      {#if links.length}
        <span class="ports">
          {#each links.slice(0, MAX_LINKS) as l (l.url)}
            <button class="port" class:live={runState === 'running'} title="{l.url} 브라우저로 열기" onclick={() => app.backend.openUrl(l.url)}>
              <span class="text">{l.label}</span> <Icon name="external" size={11} />
            </button>
          {/each}
          {#if links.length > MAX_LINKS}
            <button
              class="port rest"
              title="다른 주소 {links.length - MAX_LINKS}개"
              onclick={(e) => {
                const r = e.currentTarget.getBoundingClientRect()
                more = { x: r.left, y: r.bottom + 4 }
              }}>+{links.length - MAX_LINKS}</button
            >
          {/if}
        </span>
      {/if}
    </div>
    <div class="buttons">
      {#if active}
        <button class="btn stop" title="중지 (Ctrl+F2)" disabled={runState === 'stopping'} onclick={() => app.stop(service.id)}><Icon name="stop" size={14} /> 중지</button>
        <button class="btn" title="재시작 (Ctrl+F5)" disabled={runState === 'stopping'} onclick={() => app.restart(service.id)}><Icon name="restart" size={14} /> 재시작</button>
      {:else}
        <button class="btn run" title="시작 (Shift+F10)" onclick={() => app.start(service.id)}><Icon name="play" size={14} /> 시작</button>
        {#if DEBUG_KINDS.includes(service.type)}
          <button class="btn" title="디버그로 시작 (Shift+F9)" onclick={() => app.start(service.id, true)}><Icon name="bug" size={14} /> 디버그</button>
        {/if}
      {/if}
    </div>
  </header>

  <nav class="tabs">
    <button class:active={app.tab === 'console'} onclick={() => (app.tab = 'console')}><Icon name="terminal" size={14} /> 콘솔</button>
    <button class:active={app.tab === 'calls'} onclick={() => (app.tab = 'calls')}><Icon name="list" size={14} /> 호출</button>
    <button class:active={app.tab === 'settings'} onclick={() => (app.tab = 'settings')}><Icon name="gear" size={14} /> 설정</button>
    <span class="meta">
      {KIND_LABELS[service.type]}{groupName ? ` · ${groupName}` : ''}
      {#if repo}
        · <button class="branch" title="{repo.name} ({repo.root}) — 브랜치 보기·전환" onclick={() => app.openBranches(repo.root)}><Icon name="branch" size={11} /> {headLabel(repo)}</button>
      {/if}
    </span>
  </nav>

  <div class="body">
    {#if app.tab === 'console'}
      <ConsoleView serviceId={service.id} />
    {:else if app.tab === 'calls'}
      <CallsPanel {service} />
    {:else}
      <ServiceForm {service} />
    {/if}
  </div>
</div>

{#if more}
  <ContextMenu
    x={more.x}
    y={more.y}
    items={links.slice(MAX_LINKS).map((l) => ({ label: l.url, icon: 'external' as const, action: () => app.backend.openUrl(l.url) }))}
    onclose={() => (more = null)}
  />
{/if}

<style>
  .detail {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 16px;
    background: var(--panel);
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .state {
    flex: none;
    font-size: 12px;
    color: var(--muted);
  }
  .state.st-running {
    color: var(--ok);
  }
  .state.st-failed {
    color: var(--err);
  }
  .state.st-starting,
  .state.st-stopping {
    color: var(--warn);
  }
  .sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--faint);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .debug {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--warn) 16%, transparent);
    color: var(--warn);
    font-size: 11.5px;
    font-family: var(--font-mono);
    white-space: nowrap;
  }
  .ports {
    display: flex;
    flex: 0 1 auto;
    min-width: 0;
    gap: 4px;
  }
  .port .text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .port.rest {
    flex: none;
  }
  .port {
    min-width: 0;
    max-width: 260px;
    white-space: nowrap;
    display: flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    background: none;
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 11.5px;
    cursor: pointer;
  }
  .port.live {
    color: var(--ok);
    border-color: color-mix(in srgb, var(--ok) 45%, transparent);
  }
  .port:hover {
    color: var(--text);
  }
  .buttons {
    flex: none;
    display: flex;
    gap: 6px;
  }
  .btn {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 12px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--panel-2);
    color: var(--text);
    font: inherit;
    cursor: pointer;
  }
  .btn:hover:not(:disabled) {
    background: var(--hover);
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .btn.run {
    border-color: transparent;
    background: var(--ok-strong);
    color: #fff;
  }
  .btn.run:hover {
    background: var(--ok-strong);
    filter: brightness(1.1);
  }
  .btn.stop {
    color: var(--err);
  }
  .tabs {
    display: flex;
    align-items: flex-end;
    gap: 2px;
    padding: 0 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .tabs button {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px 7px;
    border: 0;
    border-bottom: 2px solid transparent;
    background: none;
    color: var(--muted);
    font: inherit;
    cursor: pointer;
  }
  .tabs button:hover {
    color: var(--text);
  }
  .tabs button.active {
    color: var(--text);
    border-bottom-color: var(--accent);
  }
  .tabs .meta {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-left: auto;
    padding-bottom: 8px;
    color: var(--faint);
    font-size: 12px;
  }
  .tabs .meta .branch {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    background: none;
    color: var(--muted);
    font: inherit;
    cursor: pointer;
  }
  .tabs .meta .branch:hover {
    color: var(--text);
    border-color: var(--accent);
  }
  .body {
    flex: 1;
    min-height: 0;
  }
</style>
