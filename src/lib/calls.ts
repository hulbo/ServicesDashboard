// 최근 HTTP 호출 화면(CallsPanel)용 도우미: 주소·본문의 파라미터 나누기, 보기 좋게 바꾸기.

import type { CallDetail, CallSummary, HeaderPair, SendRequest } from './types'

/** 파라미터 한 줄 (이름과 값, 디코딩한 상태) */
export interface Param {
  key: string
  value: string
  /** 원래 글자. 고치지 않은 파라미터는 이대로 보낸다 (EUC-KR 인코딩 등이 바뀌지 않게) */
  raw?: { text: string; key: string; value: string }
}

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

/** 값을 가리고 보여 줄 헤더 (로그인 정보) */
const SECRET_HEADERS = ['cookie', 'authorization', 'set-cookie', 'proxy-authorization', 'x-api-key', 'x-csrf-token', 'x-xsrf-token']

export function isSecretHeader(name: string): boolean {
  return SECRET_HEADERS.includes(name.toLowerCase())
}

export function headerOf(headers: HeaderPair[], name: string): string | undefined {
  return headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1]
}

/** `/a/b?x=1` → 경로와 쿼리 */
export function splitTarget(target: string): { path: string; query: string } {
  const i = target.indexOf('?')
  return i < 0 ? { path: target, query: '' } : { path: target.slice(0, i), query: target.slice(i + 1) }
}

function decode(s: string): string {
  const spaced = s.replace(/\+/g, ' ')
  try {
    return decodeURIComponent(spaced)
  } catch {
    return spaced // EUC-KR 등으로 인코딩된 값은 그대로 보여 준다
  }
}

/** `a=1&b=%ED%95%9C` → 파라미터 목록 */
export function parseParams(query: string): Param[] {
  return query
    .split('&')
    .filter((p) => p !== '')
    .map((text) => {
      const i = text.indexOf('=')
      const key = decode(i < 0 ? text : text.slice(0, i))
      const value = i < 0 ? '' : decode(text.slice(i + 1))
      return { key, value, raw: { text, key, value } }
    })
}

export function buildParams(params: Param[]): string {
  return params
    .filter((p) => p.key.trim() !== '')
    .map((p) =>
      p.raw && p.raw.key === p.key && p.raw.value === p.value ? p.raw.text : `${encodeURIComponent(p.key.trim())}=${encodeURIComponent(p.value)}`,
    )
    .join('&')
}

export function sameParams(a: Param[], b: Param[]): boolean {
  const clean = (l: Param[]) => l.filter((p) => p.key.trim() !== '')
  const x = clean(a)
  const y = clean(b)
  return x.length === y.length && x.every((p, i) => p.key === y[i].key && p.value === y[i].value)
}

export function isFormBody(headers: HeaderPair[]): boolean {
  return (headerOf(headers, 'content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')
}

/** JSON이면 들여쓰기해서, 아니면 그대로 */
export function pretty(text: string): string {
  const t = text.trim()
  if (!/^[[{]/.test(t)) return text
  // 큰 수는 JSON.parse를 거치면 값이 바뀌므로(1234567890123456789 등) 원래 글자를 그대로 보여 준다
  if (/\d{16,}/.test(t)) return text
  try {
    return JSON.stringify(JSON.parse(t), null, 2)
  } catch {
    return text
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return ''
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}초`
}

export function clock(at: number): string {
  const d = new Date(at)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

export type StatusTone = 'ok' | 'warn' | 'err' | 'none'

export function toneOf(c: Pick<CallSummary, 'status' | 'error'>): StatusTone {
  if (c.error) return 'err'
  if (c.status === null) return 'none'
  return c.status >= 500 ? 'err' : c.status >= 400 ? 'warn' : 'ok'
}

/** 서버의 데이터를 바꿀 수 있는 메서드 */
export function changesData(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
}

/** 찾기: 띄어 쓴 낱말이 모두 들어 있으면 (메서드·주소·상태) */
export function matchesCall(c: CallSummary, query: string): boolean {
  const hay = `${c.method ?? ''} ${c.target} ${decode(c.target)} ${c.status ?? ''}`.toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => hay.includes(w))
}

/** 화면에서 고치는 요청 */
export interface CallDraft {
  method: string
  path: string
  query: Param[]
  /** 폼 본문(x-www-form-urlencoded)일 때만 */
  form: Param[] | null
  body: string
  headers: HeaderPair[]
}

export function draftOf(d: CallDetail): CallDraft {
  const { path, query } = splitTarget(d.target)
  const text = d.reqBody.text ?? ''
  return {
    method: d.method ?? 'GET',
    path,
    query: parseParams(query),
    form: isFormBody(d.reqHeaders) && d.reqBody.text !== null ? parseParams(text) : null,
    body: pretty(text),
    headers: d.reqHeaders.map(([k, v]) => [k, v]),
  }
}

/** 고친 내용을 보낼 요청으로 바꾼다. 고치지 않은 부분은 기록된 그대로 보내게 한다. */
export function toRequest(d: CallDetail, draft: CallDraft, freshAuth: boolean): SendRequest {
  const original = draftOf(d)
  const { query } = splitTarget(d.target)
  const q = sameParams(draft.query, original.query) ? query : buildParams(draft.query)
  const path = draft.path.trim()
  let body: string | null = null
  if (draft.form && original.form) {
    if (!sameParams(draft.form, original.form)) body = buildParams(draft.form)
  } else if (draft.body !== original.body) {
    body = draft.body
  }
  const headers = [...draft.headers]
  // 손으로 채운 JSON 본문인데 형식이 없으면 서버가 415로 거절한다
  if (body?.trim() && !headerOf(headers, 'content-type')) {
    headers.push(['Content-Type', /^\s*[[{]/.test(body) ? 'application/json' : 'application/x-www-form-urlencoded'])
  }
  return {
    from: d.id,
    port: d.port,
    method: draft.method,
    target: q ? `${path}${path.includes('?') ? '&' : '?'}${q}` : path,
    headers,
    body,
    freshAuth,
  }
}
