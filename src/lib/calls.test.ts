import { describe, expect, it } from 'vitest'
import { buildParams, changesData, draftOf, formatDuration, formatSize, isSecretHeader, matchesCall, parseParams, pretty, splitTarget, toRequest, toneOf } from './calls'
import type { CallDetail } from './types'

function detail(extra: Partial<CallDetail> = {}): CallDetail {
  return {
    id: 7,
    at: 0,
    source: 'captured',
    method: 'GET',
    target: '/api/users?name=%ED%99%8D+a&page=1',
    port: 3001,
    status: 200,
    durationMs: 5,
    error: null,
    reqHeaders: [['Host', 'localhost:3001']],
    reqBody: { text: '', size: 0, truncated: false },
    resHeaders: [],
    resBody: { text: '', size: 0, truncated: false },
    ...extra,
  }
}

const plain = (l: { key: string; value: string }[]) => l.map((p) => [p.key, p.value])

describe('파라미터', () => {
  it('주소와 폼 본문을 이름·값으로 나누고 다시 합친다', () => {
    expect(splitTarget('/a?x=1?2')).toEqual({ path: '/a', query: 'x=1?2' })
    expect(plain(parseParams('name=%ED%99%8D+a&flag&&b=x=y'))).toEqual([['name', '홍 a'], ['flag', ''], ['b', 'x=y']])
    // EUC-KR로 인코딩된 값은 풀지 않고, 다른 파라미터를 고쳐도 그대로 보낸다
    const euc = parseParams('k=%B1%E8&n=1')
    expect(euc[0].value).toBe('%B1%E8')
    euc[1].value = '2'
    expect(buildParams(euc)).toBe('k=%B1%E8&n=2')
    expect(buildParams([{ key: 'a b', value: '홍&' }, { key: ' ', value: '버림' }])).toBe('a%20b=%ED%99%8D%26')
  })
})

describe('다시 호출할 요청', () => {
  it('고치지 않으면 기록된 그대로 보낸다', () => {
    const d = detail({ method: 'POST', reqBody: { text: '{"a":1}', size: 7, truncated: false } })
    const r = toRequest(d, draftOf(d), true)
    expect(r).toEqual({ from: 7, port: 3001, method: 'POST', target: d.target, headers: d.reqHeaders, body: null, freshAuth: true })
  })

  it('고친 파라미터·본문만 바꾼다', () => {
    const d = detail({ method: 'POST', reqBody: { text: '{"a":1}', size: 7, truncated: false } })
    const draft = draftOf(d)
    expect(draft.body).toBe('{\n  "a": 1\n}')
    draft.query[1].value = '2'
    draft.body = '{"a":2}'
    const r = toRequest(d, draft, false)
    expect(r.target).toBe('/api/users?name=%ED%99%8D+a&page=2')
    expect(r.body).toBe('{"a":2}')
    expect(r.headers).toContainEqual(['Content-Type', 'application/json'])
  })

  it('폼 본문은 파라미터로 고친다', () => {
    const d = detail({ method: 'POST', reqHeaders: [['content-type', 'application/x-www-form-urlencoded;charset=UTF-8']], reqBody: { text: 'id=a&pw=b', size: 9, truncated: false } })
    const draft = draftOf(d)
    expect(plain(draft.form!)).toEqual([['id', 'a'], ['pw', 'b']])
    expect(toRequest(d, draft, false).body).toBeNull()
    draft.form![0].value = '홍'
    expect(toRequest(d, draft, false).body).toBe('id=%ED%99%8D&pw=b')
  })

  it('로그에서 찾은 주소는 GET으로 시작하고 파라미터를 채울 수 있다', () => {
    const d = detail({ source: 'log', method: null, target: '/api/auth', status: null, durationMs: null, reqHeaders: [] })
    const draft = draftOf(d)
    expect(draft.method).toBe('GET')
    draft.query.push({ key: 'id', value: '1' })
    expect(toRequest(d, draft, true).target).toBe('/api/auth?id=1')
  })
})

describe('보여 주기', () => {
  it('JSON만 들여쓰고, 큰 수가 있으면 값이 바뀌지 않게 그대로 둔다', () => {
    expect(pretty('[1]')).toBe('[\n  1\n]')
    expect(pretty('{"id":1234567890123456789}')).toBe('{"id":1234567890123456789}')
    expect(pretty('{깨짐')).toBe('{깨짐')
    expect(pretty('plain')).toBe('plain')
  })

  it('크기·시간·상태', () => {
    expect([formatSize(10), formatSize(1536), formatSize(3 * 1024 * 1024)]).toEqual(['10B', '1.5KB', '3.0MB'])
    expect([formatDuration(null), formatDuration(20), formatDuration(1234), formatDuration(12345)]).toEqual(['', '20ms', '1.23초', '12.3초'])
    expect([200, 302, 404, 500, null].map((status) => toneOf({ status, error: null }))).toEqual(['ok', 'ok', 'warn', 'err', 'none'])
    expect(toneOf({ status: 200, error: '끊김' })).toBe('err')
    expect([changesData('get'), changesData('DELETE')]).toEqual([false, true])
    expect([isSecretHeader('Cookie'), isSecretHeader('Accept')]).toEqual([true, false])
  })

  it('찾기는 메서드·주소(한글 포함)·상태를 함께 본다', () => {
    const c = detail({ method: 'POST', status: 500 })
    expect(matchesCall(c, 'post 500')).toBe(true)
    expect(matchesCall(c, '홍')).toBe(true)
    expect(matchesCall(c, 'users 404')).toBe(false)
  })
})
