<script lang="ts">
  import { untrack } from 'svelte'
  import { errorMessage } from '../api'
  import { app } from '../state.svelte'
  import { METHODS, changesData, clock, draftOf, formatDuration, formatSize, isSecretHeader, matchesCall, pretty, splitTarget, toRequest, toneOf, type CallDraft, type Param } from '../calls'
  import type { CallDetail, CallList, HeaderPair, Service } from '../types'
  import { CAPTURE_KINDS, isActive } from '../types'
  import Icon from './Icon.svelte'

  let { service }: { service: Service } = $props()

  let list = $state<CallList>({ calls: [], capturing: null })
  let query = $state('')
  let selectedId = $state<number | null>(null)
  let detail = $state<CallDetail | null>(null)
  let draft = $state<CallDraft | null>(null)
  let freshAuth = $state(true)
  let sending = $state(false)
  let reveal = $state(false)
  let portInput = $state('')

  const st = $derived(app.statuses[service.id])
  const running = $derived(isActive(st?.state))
  const supported = $derived(CAPTURE_KINDS.includes(service.type))
  const on = $derived(supported && service.capture?.enabled === true)
  const capturing = $derived(list.capturing)
  const shown = $derived(query.trim() ? list.calls.filter((c) => matchesCall(c, query.trim())) : list.calls)

  /** 이미 알고 있는 서버 포트 (백엔드 launch::capture_port와 같은 순서) */
  const knownPort = $derived.by(() => {
    const given = [...(service.args ?? [])].reverse().find((a) => a.startsWith('--server.port='))
    const n = given ? Number(given.slice('--server.port='.length)) : NaN
    return n || service.capture?.port || service.ports?.[0] || st?.ports?.[0] || null
  })

  // 서비스를 바꾸면 처음부터
  $effect.pre(() => {
    void service.id
    untrack(() => {
      list = { calls: [], capturing: null }
      query = ''
      portInput = ''
      close()
    })
  })

  // 호출이 몰려도 한 번에 하나씩만 다시 읽는다
  let loading = false
  let again = false
  async function load() {
    if (loading) {
      again = true
      return
    }
    loading = true
    try {
      do {
        again = false
        const id = service.id
        const next = await app.backend.calls(id)
        if (id === service.id) list = next
        else again = true
      } while (again)
    } catch (e) {
      app.toast('error', errorMessage(e))
    } finally {
      loading = false
    }
  }
  $effect(() => {
    void service.id
    void app.callTick[service.id]
    void st?.state
    untrack(() => void load())
  })

  function show(d: CallDetail) {
    detail = d
    draft = draftOf(d)
    selectedId = d.id
    reveal = false
  }

  function close() {
    detail = null
    draft = null
    selectedId = null
  }

  async function open(id: number) {
    const svc = service.id
    selectedId = id
    try {
      const d = await app.backend.callDetail(svc, id)
      if (svc === service.id && selectedId === id) show(d)
    } catch (e) {
      app.toast('error', errorMessage(e))
      void load()
    }
  }

  const request = $derived(detail && draft ? toRequest(detail, draft, freshAuth) : null)
  const edited = $derived.by(() => {
    if (!detail || !request) return false
    return request.body !== null || request.target !== detail.target || (detail.method !== null && request.method !== detail.method)
  })

  async function send() {
    if (!request || sending) return
    const svc = service.id
    sending = true
    try {
      const d = await app.backend.callSend(svc, $state.snapshot(request) as typeof request)
      if (svc === service.id) show(d)
    } catch (e) {
      app.toast('error', `다시 호출하지 못했습니다: ${errorMessage(e)}`)
    } finally {
      sending = false
    }
  }

  function openInBrowser() {
    if (request) void app.backend.openUrl(`http://localhost:${request.port}${request.target}`)
  }

  async function copy(text: string) {
    await navigator.clipboard.writeText(text)
    app.toast('success', '복사했습니다.')
  }

  async function setCapture(enabled: boolean, restart: boolean) {
    const capture = { ...($state.snapshot(service.capture) ?? {}), enabled }
    const typed = Number(portInput)
    if (enabled && typed >= 1 && typed <= 65535) capture.port = typed
    // 로그에서만 알게 된 포트는 다음에 앱을 켰을 때도 쓰도록 적어 둔다
    else if (enabled && !capture.port && !service.ports?.length && knownPort) capture.port = knownPort
    const next = { ...($state.snapshot(service) as Service), capture }
    if (!enabled && !capture.port) delete (next as Partial<Service>).capture
    if ((await app.updateService(next)) && restart) await app.restart(service.id)
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.ctrlKey && e.key === 'Enter') {
      e.preventDefault()
      void send()
    }
  }

  const rowsOf = (text: string) => Math.min(16, Math.max(3, text.split('\n').length + 1))
</script>

{#snippet params(items: Param[], label: string)}
  <div class="params">
    {#each items as p, i (i)}
      <input class="mono" aria-label="{label} 이름" bind:value={p.key} placeholder="이름" spellcheck="false" />
      <input class="mono" aria-label="{label} 값" bind:value={p.value} placeholder="값" spellcheck="false" />
      <button class="icon" title="빼기" onclick={() => items.splice(i, 1)}><Icon name="x" size={12} /></button>
    {/each}
  </div>
  <button class="link" onclick={() => items.push({ key: '', value: '' })}><Icon name="plus" size={12} /> {label} 추가</button>
{/snippet}

{#snippet headerList(headers: HeaderPair[])}
  <details>
    <summary>헤더 {headers.length}개</summary>
    <table class="headers mono">
      <tbody>
        {#each headers as [k, v], i (i)}
          <tr>
            <th>{k}</th>
            <td>
              {#if isSecretHeader(k) && !reveal}
                <span class="faint">••••••••</span> <button class="link inline" onclick={() => (reveal = true)}>보기</button>
              {:else}{v}{/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </details>
{/snippet}

<div class="calls">
  <div class="bar">
    <label class="find">
      <Icon name="search" size={13} />
      <input bind:value={query} placeholder="주소·메서드·상태 찾기" spellcheck="false" />
    </label>
    <span class="count">{query.trim() ? `${shown.length} / ` : ''}최근 {list.calls.length}건 <span class="faint">(최대 100)</span></span>
    <span class="spacer"></span>
    {#if capturing}
      <span class="rec" title="{capturing} 포트로 온 요청의 입력과 결과를 기록하고 있습니다"><i></i> 기록 중 :{capturing}</span>
      {#if on}<button class="link" onclick={() => setCapture(false, false)}>끄기</button>{/if}
    {/if}
    <button class="icon" title="목록 비우기" disabled={!list.calls.length} onclick={() => { close(); void app.backend.clearCalls(service.id) }}><Icon name="clear" size={14} /></button>
  </div>

  {#if !supported}
    <p class="note">콘솔 로그에 찍힌 주소만 모읍니다. 입력·결과 기록은 Spring Boot 서비스에서 켤 수 있습니다.</p>
  {:else if !on && capturing}
    <p class="note">
      <span>기록을 껐습니다. 재시작하면 서버가 {capturing} 포트를 직접 엽니다.</span>
      <button class="btn" onclick={() => app.restart(service.id)}><Icon name="restart" size={13} /> 재시작</button>
    </p>
  {:else if !on}
    <div class="note">
      <span>
        지금은 콘솔 로그에 찍힌 주소만 모읍니다. 로그에는 파라미터·본문·로그인 정보가 없어, 기록을 켜야 <b>입력과 결과</b>를 보고 그대로 다시 호출할 수 있습니다.
        <span class="faint">켠 동안 이 포트는 이 PC(localhost)에서만 열리고, 기록은 메모리에만 둡니다.</span>
      </span>
      <label class="port">서버 포트 <input class="mono" inputmode="numeric" bind:value={portInput} placeholder={knownPort ? String(knownPort) : '8080'} /></label>
      <button class="btn primary" disabled={!knownPort && !Number(portInput)} onclick={() => setCapture(true, running)}>{running ? '기록 켜고 재시작' : '기록 켜기'}</button>
    </div>
  {:else if !capturing && st?.state === 'running'}
    <p class="note">
      <span>기록을 켰습니다. 재시작하면 기록을 시작합니다.</span>
      <button class="btn" onclick={() => app.restart(service.id)}><Icon name="restart" size={13} /> 재시작</button>
    </p>
  {/if}

  <div class="split">
    <div class="call-list">
      {#each shown as c (c.id)}
        {@const t = splitTarget(c.target)}
        <button class="call" class:active={c.id === selectedId} title={c.target} onclick={() => open(c.id)}>
          <span class="time">{clock(c.at)}</span>
          <span class="method m-{(c.method ?? '').toLowerCase()}">{c.method ?? '—'}</span>
          <span class="path">{t.path}{#if t.query}<span class="faint">?{t.query}</span>{/if}</span>
          {#if c.source === 'replay'}<span class="tag">다시 호출</span>{:else if c.source === 'log'}<span class="tag">로그</span>{/if}
          <span class="status s-{toneOf(c)}">{c.error ? '실패' : (c.status ?? '')}</span>
          <span class="ms">{formatDuration(c.durationMs)}</span>
        </button>
      {:else}
        <p class="empty">
          {#if query.trim()}찾는 호출이 없습니다.{:else if running}아직 호출이 없습니다. 브라우저에서 화면을 쓰면 여기에 모입니다.{:else}서비스를 시작하고 화면을 쓰면 호출이 여기에 모입니다.{/if}
        </p>
      {/each}
    </div>

    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="view" onkeydown={onKeydown}>
      {#if detail && draft && request}
        <div class="line">
          <select class="mono" aria-label="메서드" bind:value={draft.method}>
            {#each METHODS.includes(draft.method) ? METHODS : [draft.method, ...METHODS] as m (m)}<option value={m}>{m}</option>{/each}
          </select>
          <input class="mono url" aria-label="경로" bind:value={draft.path} spellcheck="false" />
          <button class="btn primary" title="이 입력으로 서버를 다시 호출합니다 (Ctrl+Enter)" disabled={sending || !running} onclick={send}>
            <Icon name="play" size={13} /> {sending ? '호출 중…' : '다시 호출'}
          </button>
          <button class="btn" title={request.method === 'GET' ? '브라우저의 로그인 상태로 이 주소를 엽니다' : '브라우저 주소창으로는 GET만 열 수 있습니다'} disabled={request.method !== 'GET'} onclick={openInBrowser}>
            <Icon name="external" size={13} /> 브라우저
          </button>
        </div>
        <div class="opts">
          <label title="기록된 로그인 정보가 만료됐을 수 있어, 이 서비스에 가장 최근에 온 호출의 Cookie·Authorization을 씁니다">
            <input type="checkbox" bind:checked={freshAuth} /> 최근 로그인 정보로
          </label>
          {#if edited}<span class="faint">고친 내용으로 보냅니다</span> <button class="link" onclick={() => detail && (draft = draftOf(detail))}>되돌리기</button>{/if}
          {#if changesData(draft.method)}<span class="warn"><Icon name="warning" size={12} /> 서버에서 실제로 다시 처리됩니다 (등록·수정·삭제)</span>{/if}
        </div>

        <section class="in">
          <h4>입력</h4>
          <h5>파라미터</h5>
          {@render params(draft.query, '파라미터')}
          {#if draft.form}
            <h5>폼 본문 <span class="faint">{formatSize(detail.reqBody.size)}</span></h5>
            {@render params(draft.form, '항목')}
          {:else if detail.reqBody.text === null}
            <h5>본문</h5>
            <p class="faint">글자가 아닌 내용입니다 ({formatSize(detail.reqBody.size)}). 다시 호출하면 그대로 보냅니다.</p>
          {:else if changesData(draft.method) || detail.reqBody.size > 0}
            <h5>본문 {#if detail.reqBody.size}<span class="faint">{formatSize(detail.reqBody.size)}</span>{/if}{#if detail.reqBody.truncated}<span class="warn"> 커서 앞부분만 기록함</span>{/if}</h5>
            <textarea class="mono" aria-label="본문" rows={rowsOf(draft.body)} bind:value={draft.body} spellcheck="false" placeholder={'{ "이름": "값" }'}></textarea>
          {/if}
          {#if detail.reqHeaders.length}{@render headerList(detail.reqHeaders)}{/if}
        </section>

        <section class="out">
          <h4>
            결과
            {#if detail.status !== null}<span class="status s-{toneOf(detail)}">{detail.status}</span>{/if}
            {#if detail.durationMs !== null}<span class="faint">{formatDuration(detail.durationMs)} · {formatSize(detail.resBody.size)} · {clock(detail.at)}</span>{/if}
            <span class="spacer"></span>
            {#if detail.resBody.text}<button class="icon" title="결과 복사" onclick={() => copy(pretty(detail?.resBody.text ?? ''))}><Icon name="copy" size={13} /></button>{/if}
          </h4>
          {#if detail.error}<p class="error">{detail.error}</p>{/if}
          {#if detail.source === 'log'}
            <p class="faint">콘솔 로그에서 찾은 주소라 입력과 결과가 없습니다. 위에서 메서드와 파라미터를 채워 호출하면 결과가 여기에 나옵니다.</p>
          {:else if detail.resBody.text === null}
            <p class="faint">글자가 아닌 내용입니다 ({formatSize(detail.resBody.size)}).</p>
          {:else if detail.resBody.text}
            <pre class="mono">{pretty(detail.resBody.text)}</pre>
            {#if detail.resBody.truncated}<p class="warn">커서 앞부분만 기록했습니다 (전체 {formatSize(detail.resBody.size)}).</p>{/if}
          {:else if !detail.error}
            <p class="faint">본문이 없습니다.</p>
          {/if}
          {#if detail.resHeaders.length}{@render headerList(detail.resHeaders)}{/if}
        </section>
      {:else}
        <p class="empty">호출을 고르면 입력과 결과가 여기에 나옵니다.</p>
      {/if}
    </div>
  </div>
</div>

<style>
  .calls {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    container-type: inline-size;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 12px;
    background: var(--panel-2);
    border-bottom: 1px solid var(--border-strong);
    font-size: 12px;
  }
  .find {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 240px;
    height: 26px;
    padding: 0 8px;
    border: 1px solid var(--input-border);
    border-radius: 5px;
    background: var(--input-bg);
    color: var(--muted);
  }
  .find input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: none;
    background: none;
    color: var(--text);
    font: inherit;
  }
  .count {
    color: var(--muted);
    white-space: nowrap;
  }
  .spacer {
    flex: 1;
  }
  .rec {
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--ok);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .rec i {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--err);
  }
  .note {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 12px;
    margin: 0;
    padding: 8px 14px;
    border-bottom: 1px solid var(--border-strong);
    background: color-mix(in srgb, var(--accent) 10%, var(--panel-2));
    color: var(--text-2);
    font-size: 12px;
    line-height: 1.55;
    word-break: keep-all;
  }
  .note > span {
    flex: 1 1 320px;
  }
  .port {
    display: flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }
  .port input {
    width: 64px;
  }
  .split {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(300px, 40%) minmax(0, 1fr);
  }
  .call-list {
    overflow: auto;
    border-right: 1px solid var(--border-strong);
  }
  .view {
    overflow: auto;
    padding: 12px 14px 20px;
  }
  /* 좁으면 위아래로 */
  @container (max-width: 760px) {
    .split {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: minmax(120px, 38%) minmax(0, 1fr);
    }
    .call-list {
      border-right: 0;
      border-bottom: 1px solid var(--border-strong);
    }
  }
  .call {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 26px;
    padding: 0 10px;
    border: 0;
    background: none;
    color: var(--text-2);
    font-family: var(--font-mono);
    font-size: 11.5px;
    text-align: left;
    cursor: pointer;
  }
  .call:hover {
    background: var(--hover);
  }
  .call.active {
    background: var(--sel);
    color: var(--text);
  }
  .time,
  .ms {
    flex: none;
    color: var(--faint);
    font-variant-numeric: tabular-nums;
  }
  .ms {
    min-width: 44px;
    text-align: right;
  }
  .method {
    flex: none;
    width: 44px;
    color: var(--muted);
    font-weight: 600;
  }
  .m-get {
    color: var(--ok);
  }
  .m-post {
    color: var(--warn);
  }
  .m-put,
  .m-patch {
    color: var(--accent-text);
  }
  .m-delete {
    color: var(--err);
  }
  .path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tag {
    flex: none;
    padding: 0 5px;
    border: 1px solid var(--border-strong);
    border-radius: 3px;
    color: var(--muted);
    font-family: var(--font-ui);
    font-size: 10.5px;
  }
  .status {
    flex: none;
    font-weight: 600;
  }
  .call .status {
    min-width: 24px;
    text-align: right;
  }
  .s-ok {
    color: var(--ok);
  }
  .s-warn {
    color: var(--warn);
  }
  .s-err {
    color: var(--err);
  }
  .empty {
    margin: 0;
    padding: 24px 16px;
    color: var(--faint);
    font-size: 12.5px;
    text-align: center;
  }
  .line {
    display: flex;
    gap: 6px;
  }
  .url {
    flex: 1;
    min-width: 80px;
  }
  .opts {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 12px;
    margin: 8px 0 0;
    color: var(--text-2);
    font-size: 12px;
  }
  .opts label {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  section {
    margin-top: 14px;
    padding: 10px 12px 12px;
    border: 1px solid var(--border-strong);
    border-radius: 7px;
    background: var(--panel-2);
  }
  h4 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font-size: 13px;
  }
  h4 .faint {
    font-weight: 400;
    font-size: 12px;
  }
  h5 {
    margin: 12px 0 6px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
  }
  .params {
    display: grid;
    grid-template-columns: minmax(80px, 34%) minmax(0, 1fr) auto;
    gap: 4px;
  }
  input:not([type='checkbox']),
  select,
  textarea {
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--input-border);
    border-radius: 5px;
    background: var(--input-bg);
    color: var(--text);
    font-size: 12px;
    min-width: 0;
    box-sizing: border-box;
  }
  .find input:not([type='checkbox']) {
    height: auto;
    padding: 0;
    border: 0;
    background: none;
  }
  input:focus,
  select:focus,
  textarea:focus {
    outline: none;
    border-color: var(--accent);
  }
  textarea {
    display: block;
    width: 100%;
    height: auto;
    padding: 7px 8px;
    line-height: 1.5;
    resize: vertical;
  }
  .mono {
    font-family: var(--font-mono);
  }
  pre {
    margin: 10px 0 0;
    padding: 8px 10px;
    border-radius: 5px;
    background: var(--console-bg);
    color: var(--console-fg);
    font-size: 12px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
  }
  details {
    margin-top: 12px;
    font-size: 12px;
  }
  summary {
    color: var(--muted);
    cursor: pointer;
  }
  .headers {
    margin-top: 6px;
    border-collapse: collapse;
    font-size: 11.5px;
    user-select: text;
  }
  .headers th {
    padding: 2px 12px 2px 0;
    color: var(--muted);
    font-weight: 400;
    text-align: left;
    vertical-align: top;
    white-space: nowrap;
  }
  .headers td {
    padding: 2px 0;
    overflow-wrap: anywhere;
  }
  .faint {
    color: var(--faint);
  }
  section p {
    margin: 8px 0 0;
    font-size: 12px;
    line-height: 1.55;
  }
  .warn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--warn);
  }
  .error {
    color: var(--err);
  }
  .btn {
    display: flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 11px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--panel);
    color: var(--text);
    font: inherit;
    font-size: 12.5px;
    white-space: nowrap;
    cursor: pointer;
  }
  .btn:hover:not(:disabled) {
    background: var(--hover);
  }
  .btn.primary {
    border-color: transparent;
    background: var(--accent);
    color: #fff;
  }
  .btn.primary:hover:not(:disabled) {
    background: var(--accent);
    filter: brightness(1.1);
  }
  .btn:disabled,
  .icon:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .icon {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: 5px;
    background: none;
    color: var(--muted);
    cursor: pointer;
  }
  .icon:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: 6px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent-text);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .bar .link,
  .opts .link,
  .link.inline {
    margin-top: 0;
  }
  .link:hover {
    text-decoration: underline;
  }
</style>
