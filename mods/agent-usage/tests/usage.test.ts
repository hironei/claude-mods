import { expect, test } from 'claude-code/testing'

import {
  EMPTY_CACHE,
  STALE_FACTOR,
  applyOutcome,
  buildClaudeView,
  claudeExpiry,
  newClaudeClock,
  buildView,
  formatRemaining,
  parseClaudeLimits,
  clampPercent,
  formatLocalDateTime,
  levelOf,
  parseRateLimits,
  sanitizeCache,
  LOCK_MS,
  displayNow,
  newDisplayClock,
  MAX_SKEW_MS,
  MIN_GAP_MS,
  shouldFetch,
} from '../hooks/lib/usage'
import type { Cache } from '../hooks/lib/usage'

const INTERVAL = 180_000

/** ローカル時刻の日時を unix 秒にする（実行環境のタイムゾーンに依存しない書き方）。 */
function localSeconds(y: number, mo: number, d: number, h = 0, mi = 0): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime() / 1000
}
function localMs(y: number, mo: number, d: number, h = 0, mi = 0): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime()
}

const NOW = localMs(2026, 12, 9, 12, 0)

/** 識別子（accountId・reset credit の id）を含む実機に近い応答。 */
function response(primary: unknown, secondary: unknown) {
  const bucket = {
    limitId: 'codex',
    primary,
    secondary,
    credits: { id: 'credit-secret-id', balance: '0' },
    planType: 'plus',
    accountId: 'acct-secret-id',
  }
  return { rateLimits: bucket, rateLimitsByLimitId: { codex: bucket }, accountId: 'acct-secret-id' }
}
const w5 = (used: number, resetsAt: number | null = localSeconds(2026, 12, 9, 15, 0)) => ({
  usedPercent: used,
  windowDurationMins: 300,
  resetsAt,
})
const w7 = (used: number, resetsAt: number | null = localSeconds(2026, 12, 14, 9, 0)) => ({
  usedPercent: used,
  windowDurationMins: 10080,
  resetsAt,
})

function cacheOf(fiveHour: number | null, weekly: number | null, fetchedAt = NOW): Cache {
  const win = (u: number | null, resetsAt: number) => (u === null ? null : { usedPercent: u, resetsAt })
  return {
    v: 1,
    lastSuccess: {
      fiveHour: win(fiveHour, localSeconds(2026, 12, 9, 15, 0)),
      weekly: win(weekly, localSeconds(2026, 12, 14, 9, 0)),
      fetchedAt,
    },
    lastAttempt: { at: fetchedAt, error: null },
    lockedAt: null,
  }
}

// ------------------------------------------------------------ パース

test('正常系: 5h と 7d の両方を読む', () => {
  const parsed = parseRateLimits(response(w5(22), w7(76)))
  expect(parsed?.fiveHour?.usedPercent).toBe(22)
  expect(parsed?.weekly?.usedPercent).toBe(76)
  expect(parsed?.weekly?.resetsAt).toBe(localSeconds(2026, 12, 14, 9, 0))
})

test('順序入れ替え: secondary が 5h でも窓の長さで判別する', () => {
  const parsed = parseRateLimits(response(w7(40), w5(10)))
  expect(parsed?.fiveHour?.usedPercent).toBe(10)
  expect(parsed?.weekly?.usedPercent).toBe(40)
})

test('片方が null ならもう片方だけを返す', () => {
  const parsed = parseRateLimits(response(w5(5), null))
  expect(parsed?.fiveHour?.usedPercent).toBe(5)
  expect(parsed?.weekly).toBe(null)
})

test('windowDurationMins が不明・null の枠は使わない', () => {
  const unknown = { usedPercent: 50, windowDurationMins: 60, resetsAt: 1 }
  const missing = { usedPercent: 50, windowDurationMins: null, resetsAt: 1 }
  expect(parseRateLimits(response(unknown, missing))).toBe(null)
  const parsed = parseRateLimits(response(missing, w7(9)))
  expect(parsed?.fiveHour).toBe(null)
  expect(parsed?.weekly?.usedPercent).toBe(9)
})

test('resetsAt が null でも割合は読める', () => {
  const parsed = parseRateLimits(response(w5(30, null), w7(31, null)))
  expect(parsed?.fiveHour?.resetsAt).toBe(null)
  expect(parsed?.weekly?.usedPercent).toBe(31)
})

test('codex バケットを rateLimits より優先し、無ければ rateLimits を使う', () => {
  const result = {
    rateLimits: { primary: w5(11), secondary: w7(12) },
    rateLimitsByLimitId: { codex: { primary: w5(21), secondary: w7(22) }, other: { primary: w5(99), secondary: w7(99) } },
  }
  expect(parseRateLimits(result)?.fiveHour?.usedPercent).toBe(21)
  expect(parseRateLimits({ rateLimits: result.rateLimits })?.fiveHour?.usedPercent).toBe(11)
})

test('窓が重複していても、先に現れた方を採用して壊れない', () => {
  const parsed = parseRateLimits(response(w5(10), w5(80)))
  expect(parsed?.fiveHour?.usedPercent).toBe(10)
  expect(parsed?.weekly).toBe(null)
})

test('不正な形は null', () => {
  expect(parseRateLimits(null)).toBe(null)
  expect(parseRateLimits('x')).toBe(null)
  expect(parseRateLimits({})).toBe(null)
  expect(parseRateLimits({ rateLimits: { primary: { usedPercent: 'a', windowDurationMins: 300 } } })).toBe(null)
})

// ------------------------------------------------------------ 割合と色

test('色の境界: 74 / 75 / 89 / 90', () => {
  expect(levelOf(0)).toBe('normal')
  expect(levelOf(74)).toBe('normal')
  expect(levelOf(75)).toBe('warn')
  expect(levelOf(89)).toBe('warn')
  expect(levelOf(90)).toBe('danger')
  expect(levelOf(100)).toBe('danger')
})

test('割合は 0〜100 に丸め、表示と色を一致させる', () => {
  expect(clampPercent(-5)).toBe(0)
  expect(clampPercent(120)).toBe(100)
  expect(clampPercent(74.6)).toBe(75)
  expect(levelOf(74.6)).toBe('warn')
})

test('0% と 100% を表示できる', () => {
  const view = buildView(cacheOf(0, 100), NOW, INTERVAL)
  expect(view.rings[0].percent).toBe(0)
  expect(view.rings[0].level).toBe('normal')
  expect(view.rings[1].percent).toBe(100)
  expect(view.rings[1].level).toBe('danger')
  expect(view.tags).toEqual([])
})

// ------------------------------------------------------------ 日時

test('リセット日時はローカル時刻で、同じ年なら年を省く', () => {
  expect(formatLocalDateTime(localSeconds(2026, 12, 14, 9, 0), NOW)).toBe('12/14 09:00')
  expect(formatLocalDateTime(localSeconds(2026, 1, 3, 23, 5), NOW)).toBe('01/03 23:05')
})

test('年をまたぐときは年を付ける', () => {
  expect(formatLocalDateTime(localSeconds(2027, 1, 3, 9, 0), NOW)).toBe('2027/01/03 09:00')
  expect(formatLocalDateTime(localSeconds(2025, 12, 31, 23, 59), NOW)).toBe('2025/12/31 23:59')
})

test('不正な時刻は「不明」', () => {
  expect(formatLocalDateTime(Number.NaN, NOW)).toBe('不明')
})

// ------------------------------------------------------------ 表示モデル

test('ホバー詳細: 使用済み / 残り / リセット', () => {
  const view = buildView(cacheOf(22, 76), NOW, INTERVAL)
  expect(view.rings[0].detail).toEqual(['5時間使用量', '使用済み：22% ／ 残り：78%', 'リセット：12/09 15:00'])
  expect(view.rings[1].detail).toEqual(['週間使用量', '使用済み：76% ／ 残り：24%', 'リセット：12/14 09:00'])
  expect(view.rings[1].level).toBe('warn')
})

test('未取得: --% で 0% にしない', () => {
  const view = buildView(EMPTY_CACHE, NOW, INTERVAL)
  expect(view.tags).toEqual(['未取得'])
  for (const ring of view.rings) {
    expect(ring.percent).toBe(null)
    expect(ring.state).toBe('none')
  }
})

test('片方の枠だけ取れたとき、欠落枠は --% で一部未取得', () => {
  const view = buildView(cacheOf(30, null), NOW, INTERVAL)
  expect(view.rings[0].percent).toBe(30)
  expect(view.rings[1].percent).toBe(null)
  expect(view.rings[1].state).toBe('missing')
  expect(view.rings[0].note).toBe(null)
  expect(view.tagDetail.join('\n')).toContain('週間使用量は応答に含まれず')
  expect(view.tags).toEqual(['一部未取得'])
})

test('失敗の種別ごとに短いラベルを出し、両枠は --%', () => {
  const kinds = [
    ['cli-missing', 'CLI未導入'],
    ['not-logged-in', '未ログイン'],
    ['timeout', 'タイムアウト'],
    ['failed', '取得失敗'],
  ] as const
  for (const [kind, label] of kinds) {
    const cache: Cache = { v: 1, lastSuccess: null, lastAttempt: { at: NOW, error: kind }, lockedAt: null }
    const view = buildView(cache, NOW, INTERVAL)
    expect(view.tags).toEqual([label])
    expect(view.rings[0].percent).toBe(null)
    expect(view.rings[1].percent).toBe(null)
    expect(view.tagDetail.length).toBeGreaterThan(0)
  }
})

test('取得失敗: 直近の成功値が新しくても通常行には出さず、ホバーに参考として残す', () => {
  const cache = cacheOf(22, 76, NOW - 60_000)
  cache.lastAttempt = { at: NOW, error: 'timeout' }
  const view = buildView(cache, NOW, INTERVAL)
  expect(view.rings[0].percent).toBe(null)
  expect(view.rings[1].percent).toBe(null)
  expect(view.rings[0].state).toBe('failed')
  expect(view.tags).toEqual(['タイムアウト'])
  const detail = view.rings[0].detail.join('\n')
  expect(detail).toContain('参考（最新値ではありません）：使用済み 22%')
  expect(detail).toContain('取得 12/09 11:59')
  expect(view.tagDetail.join('\n')).toContain('最終成功：')
})

test('失敗と期限切れが重なるときは、失敗ラベルを先頭に、期限切れも並べて隠さない', () => {
  const cache = cacheOf(22, 76, NOW - STALE_FACTOR * INTERVAL - 1)
  cache.lastAttempt = { at: NOW, error: 'failed' }
  const view = buildView(cache, NOW, INTERVAL)
  expect(view.tags).toEqual(['取得失敗', '期限切れ'])
  expect(view.rings[0].percent).toBe(null)
  expect(view.tagDetail.join('\n')).toContain('期限切れ')

  // 期限内の成功値があるだけなら、失敗ラベルのみ。
  const fresh = cacheOf(22, 76, NOW - 1000)
  fresh.lastAttempt = { at: NOW, error: 'failed' }
  expect(buildView(fresh, NOW, INTERVAL).tags).toEqual(['取得失敗'])
})

test('失敗中に resetsAt を過ぎた枠があっても期限切れを併記する', () => {
  const cache = cacheOf(22, 76, NOW - 1000)
  cache.lastSuccess!.fiveHour!.resetsAt = (NOW - 500) / 1000
  cache.lastAttempt = { at: NOW, error: 'timeout' }
  expect(buildView(cache, NOW, INTERVAL).tags).toEqual(['タイムアウト', '期限切れ'])
})

test('期限切れ: 取得間隔の 3 倍を超えた値は最新値として出さない', () => {
  const fresh = buildView(cacheOf(22, 76, NOW - STALE_FACTOR * INTERVAL), NOW, INTERVAL)
  expect(fresh.rings[0].percent).toBe(22)

  const stale = buildView(cacheOf(22, 76, NOW - STALE_FACTOR * INTERVAL - 1), NOW, INTERVAL)
  expect(stale.rings[0].percent).toBe(null)
  expect(stale.rings[0].state).toBe('expired')
  expect(stale.tags).toEqual(['期限切れ'])
  expect(stale.rings[0].note).toBe('期限切れ')
  expect(stale.rings[0].detail.join('\n')).toContain('最終取得：')
  expect(stale.rings[0].detail.join('\n')).toContain('最終成功から 9 分を超えました')
})

test('期限切れ: resetsAt を過ぎた枠だけ値を出さない', () => {
  const cache = cacheOf(22, 76, NOW - 1000)
  cache.lastSuccess!.fiveHour!.resetsAt = (NOW - 1000) / 1000
  const view = buildView(cache, NOW, INTERVAL)
  expect(view.rings[0].state).toBe('expired')
  expect(view.rings[0].percent).toBe(null)
  expect(view.rings[1].percent).toBe(76)
  expect(view.tags).toEqual(['期限切れ'])
})

test('resetsAt が null の枠は日時を「不明」と表示する', () => {
  const cache = cacheOf(22, 76)
  cache.lastSuccess!.weekly!.resetsAt = null
  expect(buildView(cache, NOW, INTERVAL).rings[1].detail[2]).toBe('リセット：不明')
})

// ------------------------------------------------------------ キャッシュ共有

test('直近の試行から 175 秒未満なら取得しない（175 秒ちょうどで取得できる）', () => {
  expect(MIN_GAP_MS).toBe(175_000)
  expect(shouldFetch(cacheOf(1, 2, NOW - MIN_GAP_MS + 1), NOW)).toBe(false)
  expect(shouldFetch(cacheOf(1, 2, NOW - MIN_GAP_MS), NOW)).toBe(true)
})

test('失敗した試行も同じ基準で再取得を抑える', () => {
  const cache: Cache = { ...EMPTY_CACHE, lastAttempt: { at: NOW - 1000, error: 'failed' } }
  expect(shouldFetch(cache, NOW)).toBe(false)
})

test('ロックは、5 分の経過と同じロックの連続観測（recovered）の両方がそろうまで有効', () => {
  expect(LOCK_MS).toBe(300_000)
  const old = { ...EMPTY_CACHE, lockedAt: NOW - LOCK_MS }
  expect(shouldFetch(old, NOW)).toBe(false) // 経過だけでは失効しない
  expect(shouldFetch(old, NOW, { lock: true, attempt: false })).toBe(true)
  const young = { ...EMPTY_CACHE, lockedAt: NOW - LOCK_MS + 1 }
  expect(shouldFetch(young, NOW, { lock: true, attempt: false })).toBe(false) // 観測だけでも失効しない
})

test('キャッシュが空なら取得する', () => {
  expect(shouldFetch(EMPTY_CACHE, NOW)).toBe(true)
})

test('時計が巻き戻っている間（MAX_SKEW 以内）は、ロックも試行時刻も有効として取得しない', () => {
  const back = 10 * 60_000
  expect(shouldFetch({ ...EMPTY_CACHE, lockedAt: NOW + back }, NOW)).toBe(false)
  expect(shouldFetch({ ...EMPTY_CACHE, lastAttempt: { at: NOW + back, error: null } }, NOW)).toBe(false)
  expect(shouldFetch({ ...EMPTY_CACHE, lockedAt: NOW + MAX_SKEW_MS }, NOW)).toBe(false)
})

test('巻き戻りが MAX_SKEW を超える未来の値は、観測による回復（recovered）がない限り抑止し続ける', () => {
  const far = NOW + MAX_SKEW_MS + 1
  const lock = { ...EMPTY_CACHE, lockedAt: far }
  const attempt = { ...EMPTY_CACHE, lastAttempt: { at: far, error: null } }
  expect(shouldFetch(lock, NOW)).toBe(false)
  expect(shouldFetch(attempt, NOW)).toBe(false)
  expect(shouldFetch(lock, NOW, { lock: true, attempt: false })).toBe(true)
  expect(shouldFetch(attempt, NOW, { lock: false, attempt: true })).toBe(true)
  // 時計が追いつけば通常の判定に戻る
  expect(shouldFetch({ ...EMPTY_CACHE, lastAttempt: { at: NOW - MIN_GAP_MS, error: null } }, NOW)).toBe(true)
})

test('表示: 最終成功の取得時刻が現在より未来（時計の巻き戻り）なら、量にかかわらず通常色の最新値にしない', () => {
  for (const back of [1_000, 60_000, 10 * 3600_000]) {
    const view = buildView(cacheOf(22, 76, NOW + back), NOW, INTERVAL)
    expect(view.rings[0].percent).toBe(null)
    expect(view.rings[1].percent).toBe(null)
    expect(view.tags).toEqual(['期限切れ'])
  }
  // 巻き戻りのない通常の表示は従来どおり
  const normal = buildView(cacheOf(22, 76, NOW - 1_000), NOW, INTERVAL)
  expect(normal.rings[0].percent).toBe(22)
  expect(normal.tags).toEqual([])
})

test('表示: 期限切れだった値は、時計を巻き戻しても通常色に戻らない', () => {
  const cache = cacheOf(22, 76, NOW)
  const later = NOW + STALE_FACTOR * INTERVAL + 1
  expect(buildView(cache, later, INTERVAL).rings[0].percent).toBe(null) // 期限切れ
  expect(buildView(cache, NOW - 3600_000, INTERVAL).rings[0].percent).toBe(null) // 巻き戻し後も戻らない
})

test('キャッシュには識別子が入らない', () => {
  const windows = parseRateLimits(response(w5(22), w7(76)))!
  const cache = applyOutcome(EMPTY_CACHE, { ok: true, ...windows }, NOW)
  const text = JSON.stringify(cache)
  expect(text).not.toContain('acct-secret-id')
  expect(text).not.toContain('credit-secret-id')
  expect(text).not.toContain('plus')
  expect(Object.keys(cache).sort()).toEqual(['lastAttempt', 'lastSuccess', 'lockedAt', 'v'])
  expect(Object.keys(cache.lastSuccess!).sort()).toEqual(['fetchedAt', 'fiveHour', 'seq', 'weekly'])
})

test('ストアから読んだ値は許可したフィールドだけに絞る', () => {
  const dirty = {
    v: 1,
    accountId: 'acct-secret-id',
    lastSuccess: { fiveHour: { usedPercent: 5, resetsAt: 10, accountId: 'acct-secret-id' }, weekly: null, fetchedAt: 99, token: 't' },
    lastAttempt: { at: 100, error: 'weird', detail: 'x' },
    lockedAt: null,
  }
  const clean = sanitizeCache(dirty)
  expect(JSON.stringify(clean)).not.toContain('acct-secret-id')
  expect(JSON.stringify(clean)).not.toContain('"token"')
  expect(clean.lastAttempt).toEqual({ at: 100, error: null, reason: null })
  expect(sanitizeCache('garbage')).toEqual(EMPTY_CACHE)
  expect(sanitizeCache({ v: 2 })).toEqual(EMPTY_CACHE)
})

test('失敗の反映は直近の成功値を保ち、ロックを外す', () => {
  const before = { ...cacheOf(1, 2, NOW - 5000), lockedAt: NOW - 100 }
  const after = applyOutcome(before, { ok: false, kind: 'timeout' }, NOW)
  expect(after.lastSuccess).toEqual(before.lastSuccess)
  expect(after.lastAttempt).toEqual({ at: NOW, error: 'timeout', reason: null })
  expect(after.lockedAt).toBe(null)
})

test('取得失敗では、応答に含まれなかった枠も --% の失敗扱い（両枠 --%）', () => {
  const cache = cacheOf(22, null, NOW - 1000)
  cache.lastAttempt = { at: NOW, error: 'timeout' }
  const view = buildView(cache, NOW, INTERVAL)
  expect(view.rings.map(r => r.state)).toEqual(['failed', 'failed'])
  expect(view.rings.map(r => r.percent)).toEqual([null, null])
})

test('一般の取得失敗は、理由区分ごとに固定の説明を出す。生の文言は出ない', () => {
  const expected: Record<string, string> = {
    'launch-refused': '起動を拒否されました',
    protocol: '応答が不正',
    exited: '応答の前に codex が終了',
  }
  for (const reason of ['launch-refused', 'protocol', 'exited'] as const) {
    const cache = cacheOf(22, 76, NOW - 1000)
    cache.lastAttempt = { at: NOW, error: 'failed', reason }
    const view = buildView(cache, NOW, INTERVAL)
    expect(view.tagDetail.join('\n')).toContain(expected[reason]!)
  }
  const none = cacheOf(22, 76, NOW - 1000)
  none.lastAttempt = { at: NOW, error: 'failed', reason: null }
  expect(buildView(none, NOW, INTERVAL).tagDetail.join('\n')).not.toContain('原因')
})

test('理由区分は failed のときだけ保存し、未知の値や古い形式（reason なし）は安全に読み飛ばす', () => {
  const read = (attempt: unknown) => sanitizeCache({ v: 1, lastSuccess: null, lastAttempt: attempt, lockedAt: null }).lastAttempt
  expect(read({ at: 1, error: 'failed', reason: 'exited' })).toEqual({ at: 1, error: 'failed', reason: 'exited' })
  expect(read({ at: 1, error: 'failed' })).toEqual({ at: 1, error: 'failed', reason: null })
  expect(read({ at: 1, error: 'failed', reason: 'ENOENT: C:/secret' })).toEqual({ at: 1, error: 'failed', reason: null })
  expect(read({ at: 1, error: 'timeout', reason: 'exited' })).toEqual({ at: 1, error: 'timeout', reason: null })
})

// ------------------------------------------------------------ 描画時刻の単調化

/** 取得時刻 T、リセットは 5h 枠が resetIn 後。表示用の時計を通して描く。 */
function shownAt(clock: ReturnType<typeof newDisplayClock>, cache: Cache, now: number) {
  return buildView(cache, now, INTERVAL, displayNow(clock, cache, now))
}

test('表示の単調化: 鮮度期限（9 分）の直後に少し巻き戻しても、期限切れのまま', () => {
  const T = NOW
  const cache = cacheOf(22, 76, T)
  const clock = newDisplayClock()
  expect(shownAt(clock, cache, T + 60_000).rings[0].percent).toBe(22)
  const expired = shownAt(clock, cache, T + STALE_FACTOR * INTERVAL + 1_000)
  expect(expired.rings[0].percent).toBe(null)
  const back = shownAt(clock, cache, T + 8 * 60_000) // 9 分 1 秒 → 8 分に巻き戻す
  expect(back.rings[0].percent).toBe(null)
  expect(back.tags).toEqual(['期限切れ'])
})

test('表示の単調化: 枠のリセット時刻の直後に少し巻き戻しても、期限切れのまま', () => {
  const reset = cacheOf(22, 76).lastSuccess!.fiveHour!.resetsAt! * 1000
  const cache = cacheOf(22, 76, reset - 60_000)
  const clock = newDisplayClock()
  expect(shownAt(clock, cache, reset - 5_000).rings[0].percent).toBe(22)
  expect(shownAt(clock, cache, reset + 1_000).rings[0].percent).toBe(null)
  expect(shownAt(clock, cache, reset - 1_000).rings[0].percent).toBe(null)
})

test('表示の単調化: 新しい取得結果が入れば通常色に戻れる（過去へ戻った時計からでも数え直す）', () => {
  const clock = newDisplayClock()
  const old = cacheOf(22, 76, NOW)
  expect(shownAt(clock, old, NOW + 3 * 3600_000).rings[0].percent).toBe(null) // 時計が大きく進んだ
  const fresh = cacheOf(30, 40, NOW - 2 * 3600_000 + 1_000) // 時計が戻ってから新しく取得した値
  expect(shownAt(clock, fresh, NOW - 2 * 3600_000 + 2_000).rings[0].percent).toBe(30)
})

test('表示の単調化: 巻き戻りのない通常の表示は従来どおり', () => {
  const clock = newDisplayClock()
  const cache = cacheOf(22, 76, NOW)
  for (const t of [NOW + 1_000, NOW + 60_000, NOW + 5 * 60_000]) {
    expect(shownAt(clock, cache, t).rings[0].percent).toBe(22)
  }
  expect(shownAt(clock, cache, NOW + STALE_FACTOR * INTERVAL + 1).rings[0].percent).toBe(null)
})

test('表示の単調化: 読み取り失敗で空のキャッシュを挟んでも、期限切れは維持される', () => {
  const clock = newDisplayClock()
  const cache = cacheOf(22, 76, NOW)
  expect(shownAt(clock, cache, NOW + 60_000).rings[0].percent).toBe(22)
  expect(shownAt(clock, cache, NOW + STALE_FACTOR * INTERVAL + 1_000).rings[0].percent).toBe(null)
  shownAt(clock, EMPTY_CACHE, NOW + 8 * 60_000) // 読み取り失敗（空）で描画
  expect(shownAt(clock, cache, NOW + 8 * 60_000).rings[0].percent).toBe(null) // 同じ値が戻っても期限切れ
})

test('表示の単調化: 実際の現在時刻が取得時刻より前に戻ったら、不整合として最新値にしない', () => {
  const clock = newDisplayClock()
  const cache = cacheOf(22, 76, NOW)
  expect(shownAt(clock, cache, NOW + 60_000).rings[0].percent).toBe(22)
  const back = shownAt(clock, cache, NOW - 60_000) // 取得時刻より前へ
  expect(back.rings[0].percent).toBe(null)
  expect(back.tags).toEqual(['期限切れ'])
})

test('ホバー文言: 取得時刻の不整合・鮮度期限・リセット時刻超過を、別の固定文言で示す', () => {
  const detail = (cache: Cache, now: number, shown = now) => buildView(cache, now, INTERVAL, shown).rings[0].detail.join('\n')
  const inconsistent = detail(cacheOf(22, 76, NOW + 60_000), NOW)
  expect(inconsistent).toContain('取得時刻が現在より未来です')
  expect(inconsistent).not.toContain('リセット時刻を過ぎました')
  expect(inconsistent).not.toContain('最終成功から 9 分')

  const stale = detail(cacheOf(22, 76, NOW - STALE_FACTOR * INTERVAL - 1), NOW)
  expect(stale).toContain('最終成功から 9 分を超えました')
  expect(stale).not.toContain('取得時刻が現在より未来')
  expect(stale).not.toContain('リセット時刻を過ぎました')

  const reset = cacheOf(22, 76, NOW)
  const resetAt = reset.lastSuccess!.fiveHour!.resetsAt! * 1000
  const afterReset = buildView(cacheOf(22, 76, resetAt - 60_000), resetAt + 1_000, INTERVAL).rings[0].detail.join('\n')
  expect(afterReset).toContain('リセット時刻を過ぎました')
  expect(afterReset).not.toContain('取得時刻が現在より未来')
  expect(afterReset).not.toContain('最終成功から 9 分')
})

test('連番: 成功取得ごとに 1 ずつ増え、失敗では変わらない。旧形式（連番なし・不正）は 0 として読む', () => {
  const windows = parseRateLimits(response(w5(22), w7(76)))!
  const first = applyOutcome(EMPTY_CACHE, { ok: true, ...windows }, NOW)
  expect(first.lastSuccess?.seq).toBe(1)
  const failed = applyOutcome(first, { ok: false, kind: 'timeout' }, NOW + 1)
  expect(failed.lastSuccess?.seq).toBe(1)
  expect(applyOutcome(failed, { ok: true, ...windows }, NOW + 2).lastSuccess?.seq).toBe(2)

  const read = (seq: unknown) =>
    sanitizeCache({ v: 1, lastSuccess: { fiveHour: null, weekly: null, fetchedAt: NOW, seq }, lastAttempt: null, lockedAt: null }).lastSuccess?.seq
  expect(read(5)).toBe(5)
  for (const bad of [undefined, -1, 1.5, '3', null, Number.NaN]) expect(read(bad)).toBe(0)
})

test('表示の単調化: 時計を巻き戻した後、取得時刻が前回と同一でも、連番が新しければ通常色で表示される', () => {
  const clock = newDisplayClock()
  const previous = cacheOf(22, 76, NOW)
  previous.lastSuccess!.seq = 1
  expect(shownAt(clock, previous, NOW + 60_000).rings[0].percent).toBe(22)
  expect(shownAt(clock, previous, NOW + STALE_FACTOR * INTERVAL + 1_000).rings[0].percent).toBe(null)
  expect(shownAt(clock, previous, NOW + 8 * 60_000).rings[0].percent).toBe(null) // 同じ連番: 期限切れのまま

  const renewed = cacheOf(30, 40, NOW) // 時計が戻った後に、同じミリ秒で取得
  renewed.lastSuccess!.seq = 2
  expect(shownAt(clock, renewed, NOW + 1).rings[0].percent).toBe(30)
})

// ---------------------------------------------------------------- 残り時間

const MIN = 60_000
const H = 3_600_000
const T0 = new Date(2026, 11, 9, 12, 0, 0).getTime()

test('残り時間: 24 時間以上は日数、24 時間未満は時間、1 時間未満は「あと1時間未満」（すべて切り捨て）', () => {
  const at = (ms: number) => formatRemaining(T0 + ms, T0)
  expect(at(1)).toBe('あと1時間未満') // リセット直前
  expect(at(59 * MIN)).toBe('あと1時間未満')
  expect(at(59 * MIN + 59_999)).toBe('あと1時間未満')
  expect(at(H)).toBe('あと1時間')
  expect(at(H + 59 * MIN)).toBe('あと1時間')
  expect(at(23 * H + 59 * MIN)).toBe('あと23時間')
  expect(at(24 * H)).toBe('あと1日') // ちょうど 24 時間
  expect(at(25 * H)).toBe('あと1日')
  expect(at(47 * H + 59 * MIN)).toBe('あと1日')
  expect(at(48 * H)).toBe('あと2日')
  expect(at(3 * 24 * H + 5 * H)).toBe('あと3日')
})

test('残り時間: リセット時刻ちょうど・過去・null・不正は出さない', () => {
  expect(formatRemaining(T0, T0)).toBeNull() // リセット直後（0）
  expect(formatRemaining(T0 - 1, T0)).toBeNull()
  expect(formatRemaining(T0 - 5 * H, T0)).toBeNull()
  expect(formatRemaining(null, T0)).toBeNull()
  expect(formatRemaining(Number.NaN, T0)).toBeNull()
  expect(formatRemaining(Number.POSITIVE_INFINITY, T0)).toBeNull()
  expect(formatRemaining(T0 + H, Number.NaN)).toBeNull()
})

function cacheWith(weeklyResetsInMs: number | null, fiveHour = true): Cache {
  return {
    v: 1,
    lastSuccess: {
      fiveHour: fiveHour ? { usedPercent: 10, resetsAt: Math.floor(T0 / 1000) + 3600 } : null,
      weekly: { usedPercent: 20, resetsAt: weeklyResetsInMs === null ? null : Math.floor(T0 / 1000) + weeklyResetsInMs / 1000 },
      fetchedAt: T0 - 1000,
    },
    lastAttempt: { at: T0 - 1000, error: null },
    lockedAt: null,
  }
}

test('Codex の buildView: 残り時間は 7d の ok だけに付き、5h・期限切れ・失敗・resetsAt なしには付かない', () => {
  const ok = buildView(cacheWith(30 * H), T0, 180_000)
  expect(ok.rings[1].remaining).toBe('あと1日')
  expect(ok.rings[0].remaining).toBeNull() // 5h は出さない

  expect(buildView(cacheWith(null), T0, 180_000).rings[1].remaining).toBeNull() // resetsAt なし
  const reset = buildView(cacheWith(30 * H), T0 + 31 * H, 180_000, T0 + 31 * H) // リセット後（かつ古い）
  expect(reset.rings[1].state).toBe('expired')
  expect(reset.rings[1].remaining).toBeNull()
  const failed = cacheWith(30 * H)
  failed.lastAttempt = { at: T0, error: 'failed' }
  expect(buildView(failed, T0, 180_000).rings[1].remaining).toBeNull()
  expect(buildView(EMPTY_CACHE, T0, 180_000).rings[1].remaining).toBeNull()
})

// ---------------------------------------------------------------- Claude の解析

const isoAt = (ms: number) => new Date(ms).toISOString()

test('Claude 解析: kind の値で 5h / 7d を選ぶ（順序に依存しない）。spend_limit などは無視する', () => {
  const a = { kind: 'five_hour', percentUsed: 18.4, resetsAt: isoAt(T0 + H) }
  const b = { kind: 'seven_day', percentUsed: 41, resetsAt: isoAt(T0 + 24 * H) }
  const spend = { kind: 'spend_limit', percentUsed: 99 }
  const forward = parseClaudeLimits([a, b, spend])
  const reversed = parseClaudeLimits([spend, b, a])
  expect(forward).toEqual(reversed)
  expect(forward.fiveHour).toEqual({ usedPercent: 18.4, resetsAtMs: T0 + H })
  expect(forward.weekly).toEqual({ usedPercent: 41, resetsAtMs: T0 + 24 * H })
  expect(parseClaudeLimits([spend])).toEqual({ fiveHour: null, weekly: null })
})

test('Claude 解析: 片枠だけ、空、配列でない値は、欠落を null にする', () => {
  expect(parseClaudeLimits([{ kind: 'seven_day', percentUsed: 5 }])).toEqual({
    fiveHour: null,
    weekly: { usedPercent: 5, resetsAtMs: null },
  })
  expect(parseClaudeLimits([])).toEqual({ fiveHour: null, weekly: null })
  for (const bad of [undefined, null, 'x', 3, {}]) expect(parseClaudeLimits(bad)).toEqual({ fiveHour: null, weekly: null })
})

test('Claude 解析: 非有限の割合は未取得。resetsAt が無い・不正なら null（割合は残す）。同じ kind は先の有効な方', () => {
  const parsed = parseClaudeLimits([
    { kind: 'five_hour', percentUsed: Number.NaN },
    { kind: 'five_hour', percentUsed: 7, resetsAt: 'not-a-date' },
    { kind: 'five_hour', percentUsed: 8 },
    { kind: 'seven_day', percentUsed: Number.POSITIVE_INFINITY },
    { kind: 'seven_day', percentUsed: '9' },
    null,
    'x',
  ])
  expect(parsed.fiveHour).toEqual({ usedPercent: 7, resetsAtMs: null })
  expect(parsed.weekly).toBeNull()
})

test('Claude 表示: 小数 1 桁は丸め、100 超は 100、色は境界（74/75/89/90）で変わる', () => {
  const view = (p5: number, p7: number) =>
    buildClaudeView(
      { fiveHour: { usedPercent: p5, resetsAtMs: T0 + H }, weekly: { usedPercent: p7, resetsAtMs: T0 + 5 * 24 * H } },
      T0,
      T0,
    )
  const v = view(74.4, 74.6)
  expect([v.rings[0].percent, v.rings[0].level]).toEqual([74, 'normal'])
  expect([v.rings[1].percent, v.rings[1].level]).toEqual([75, 'warn'])
  expect(view(89.4, 89.6).rings.map(r => [r.percent, r.level])).toEqual([[89, 'warn'], [90, 'danger']])
  expect(view(103.2, -1).rings.map(r => r.percent)).toEqual([100, 0]) // 100 超は 100、負は 0
  expect(view(0, 0).rings[0].percent).toBe(0) // 0% は取得できた値（未取得ではない）
  expect(view(0, 0).tags).toEqual([])
})

test('Claude 表示: 取得失敗・空は両枠 --% と [未取得]（理由は区別）、片枠は [一部未取得]', () => {
  const failed = buildClaudeView(null, T0, T0)
  expect(failed.rings.map(r => [r.state, r.percent])).toEqual([['none', null], ['none', null]])
  expect(failed.tags).toEqual(['未取得'])
  expect(failed.tagDetail.join('')).toContain('取得できませんでした')

  const empty = buildClaudeView({ fiveHour: null, weekly: null }, T0, T0)
  expect(empty.tags).toEqual(['未取得'])
  expect(empty.tagDetail.join('')).toContain('サブスクリプション以外')

  const partial = buildClaudeView({ fiveHour: { usedPercent: 3, resetsAtMs: null }, weekly: null }, T0, T0)
  expect(partial.rings.map(r => r.state)).toEqual(['ok', 'missing'])
  expect(partial.tags).toEqual(['一部未取得'])
})

test('Claude 表示: resetsAt が現在以前なら --% と期限切れ。resetsAt なしは判定しない。7d の残り時間は ok のときだけ', () => {
  const win = (resetsAtMs: number | null) => ({ usedPercent: 50, resetsAtMs })
  const exact = buildClaudeView({ fiveHour: win(T0), weekly: win(T0 + 2 * H) }, T0, T0)
  expect(exact.rings[0]).toMatchObject({ state: 'expired', percent: null, note: '期限切れ', remaining: null })
  expect(exact.rings[1]).toMatchObject({ state: 'ok', percent: 50, remaining: 'あと2時間' })
  expect(exact.tags).toEqual(['期限切れ'])

  const justBefore = buildClaudeView({ fiveHour: win(T0 + 1), weekly: win(null) }, T0, T0)
  expect(justBefore.rings[0].state).toBe('ok')
  expect(justBefore.rings[1]).toMatchObject({ state: 'ok', remaining: null }) // resetsAt なしは期限判定も残り時間もなし
  expect(justBefore.rings[0].remaining).toBeNull() // 5h には出さない

  const expiredWeekly = buildClaudeView({ fiveHour: win(T0 + H), weekly: win(T0 - 5) }, T0, T0)
  expect(expiredWeekly.rings[1]).toMatchObject({ state: 'expired', remaining: null })
  // 期限判定には単調化した時刻（shownNow）を使う。実時刻が巻き戻っても期限切れのまま。
  expect(buildClaudeView({ fiveHour: win(T0 + H), weekly: win(T0 + 2 * H) }, T0 - 10 * MIN, T0 + 3 * H).rings[0].state).toBe('expired')
})

test('Claude 表示: ホバーは 使用済み／残り／リセット（ローカル時刻）。resetsAt なしは「不明」', () => {
  const view = buildClaudeView(
    { fiveHour: { usedPercent: 18.4, resetsAtMs: T0 + 3 * H }, weekly: { usedPercent: 41, resetsAtMs: null } },
    T0,
    T0,
  )
  expect(view.rings[0].detail).toEqual(['5時間使用量', '使用済み：18% ／ 残り：82%', 'リセット：12/09 15:00'])
  expect(view.rings[1].detail).toEqual(['週間使用量', '使用済み：41% ／ 残り：59%', 'リセット：不明'])
})

test('Claude 表示: 片枠だけ報告され、その枠が期限切れなら [期限切れ] と [一部未取得] を両方出す', () => {
  const view = buildClaudeView({ fiveHour: null, weekly: { usedPercent: 60, resetsAtMs: T0 - 1 } }, T0, T0)
  expect(view.rings.map(r => r.state)).toEqual(['missing', 'expired'])
  expect(view.rings[1]).toMatchObject({ percent: null, note: '期限切れ', remaining: null })
  expect(view.tags).toEqual(['期限切れ', '一部未取得'])
  expect(view.tagDetail.join('')).toContain('5時間使用量')
})

const W = (usedPercent: number, resetsAtMs: number | null) => ({ usedPercent, resetsAtMs })

function judge(clock: ReturnType<typeof newClaudeClock>, windows: Parameters<typeof claudeExpiry>[1], now: number) {
  return buildClaudeView(windows, now, claudeExpiry(clock, windows, now))
}

test('Claude の期限切れ: リセット時刻を過ぎたら期限切れで、時計を巻き戻しても戻らない', () => {
  const clock = newClaudeClock()
  const week = { fiveHour: null, weekly: W(55, T0 + H) }
  expect(judge(clock, week, T0).rings[1].state).toBe('ok')
  expect(judge(clock, week, T0 + 2 * H).rings[1].state).toBe('expired')
  expect(judge(clock, week, T0).rings[1].state).toBe('expired') // 巻き戻し
  expect(judge(clock, null, T0).rings[1].state).toBe('none') // 呼び出し失敗でも記憶は消えない
  expect(judge(clock, week, T0).rings[1].state).toBe('expired')
})

test('Claude の期限切れ: (1) 巻き戻し後に同じリセット時刻で割合だけ変わっても期限切れのまま', () => {
  const clock = newClaudeClock()
  judge(clock, { fiveHour: null, weekly: W(55, T0 + H) }, T0 + 2 * H)
  expect(judge(clock, { fiveHour: null, weekly: W(70, T0 + H) }, T0).rings[1].state).toBe('expired')
})

test('Claude の期限切れ: (2) 枠の欠落中にリセット時刻をまたぎ、巻き戻して同じ枠が戻っても期限切れ', () => {
  const clock = newClaudeClock()
  judge(clock, { fiveHour: null, weekly: W(55, T0 + H) }, T0) // 有効だった
  judge(clock, { fiveHour: null, weekly: null }, T0 + 2 * H) // 欠落中に期限をまたぐ（空応答）
  // 欠落中に期限をまたいだことは、最後に見たリセット時刻から記録される。巻き戻して同じ枠が戻っても期限切れ。
  expect(judge(clock, { fiveHour: null, weekly: W(55, T0 + H) }, T0).rings[1].state).toBe('expired')
})

test('Claude の期限切れ: (3) 別枠の追加・空応答を挟んでも、同じ 7d の期限切れは戻らない', () => {
  const week = W(55, T0 + H)
  const five = W(10, T0 + 3 * H)
  const a = newClaudeClock()
  judge(a, { fiveHour: null, weekly: week }, T0 + 2 * H)
  const added = judge(a, { fiveHour: five, weekly: week }, T0)
  expect(added.rings[1].state).toBe('expired')
  expect(added.rings[0]).toMatchObject({ state: 'ok', percent: 10 })
  const b = newClaudeClock()
  judge(b, { fiveHour: null, weekly: week }, T0 + 2 * H)
  judge(b, { fiveHour: null, weekly: null }, T0)
  expect(judge(b, { fiveHour: null, weekly: week }, T0).rings[1].state).toBe('expired')
})

test('Claude の期限切れ: (4) より未来のリセット時刻を持つ新しい枠は有効表示になる。リセット時刻が無い枠は判定しない', () => {
  const clock = newClaudeClock()
  judge(clock, { fiveHour: null, weekly: W(55, T0 + H) }, T0 + 2 * H)
  const fresh = judge(clock, { fiveHour: null, weekly: W(3, T0 + 7 * 24 * H) }, T0)
  expect(fresh.rings[1]).toMatchObject({ state: 'ok', percent: 3 })
  // 新しい枠が来たあと、同じ（古い）リセット時刻が再び現れても期限切れのまま。
  expect(judge(clock, { fiveHour: null, weekly: W(9, T0 + H) }, T0).rings[1].state).toBe('expired')
  expect(judge(newClaudeClock(), { fiveHour: null, weekly: W(1, null) }, T0 + 99 * H).rings[1].state).toBe('ok')
})
