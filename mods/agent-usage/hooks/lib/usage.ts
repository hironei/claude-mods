// 純粋ロジック: 応答のパース、窓の識別、割合・色の判定、期限切れ判定、日時整形、キャッシュ判定。
// ここでは入出力（プロセス・ストア・描画）を一切行わない。

export const FIVE_HOUR_MINUTES = 300
export const WEEKLY_MINUTES = 10080

export type WindowKey = 'fiveHour' | 'weekly'

/** 1 つの使用量枠。保持してよい値はこの 2 つだけ（識別子は持たない）。 */
export type WindowUsage = {
  usedPercent: number
  /** リセット時刻（unix 秒）。不明なら null。 */
  resetsAt: number | null
}

export type Windows = { fiveHour: WindowUsage | null; weekly: WindowUsage | null }

export type Snapshot = Windows & {
  /** 取得に成功した時刻（unix ミリ秒）。 */
  fetchedAt: number
  /** 成功取得ごとに 1 ずつ増える連番（壁時計と独立。新しい取得の識別に使う）。旧形式は 0。 */
  seq?: number
}

export type FailureKind = 'cli-missing' | 'not-logged-in' | 'timeout' | 'failed'

/** 一般の取得失敗（failed）の固定の理由区分。生のエラー文言は保存しない。 */
export type FailureReason = 'launch-refused' | 'protocol' | 'exited'
const REASONS: readonly FailureReason[] = ['launch-refused', 'protocol', 'exited']

/** セッション間で共有するキャッシュ。割合・窓種別・resetsAt・取得時刻・状態種別のみ。 */
export type Cache = {
  v: 1
  lastSuccess: Snapshot | null
  lastAttempt: { at: number; error: FailureKind | null; reason?: FailureReason | null } | null
  /** 取得開始時刻（簡易ロック）。ロックなしは null。 */
  lockedAt: number | null
}

export const EMPTY_CACHE: Cache = { v: 1, lastSuccess: null, lastAttempt: null, lockedAt: null }

export type FetchOutcome = ({ ok: true } & Windows) | { ok: false; kind: FailureKind; reason?: FailureReason }

// ---------------------------------------------------------------- パース

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 非負の整数ならそのまま、それ以外（無い・不正な旧形式）は 0。 */
function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readBucket(bucket: unknown): Windows {
  const out: Windows = { fiveHour: null, weekly: null }
  if (!isObject(bucket)) return out

  for (const slot of [bucket.primary, bucket.secondary]) {
    if (!isObject(slot)) continue
    const used = finiteNumber(slot.usedPercent)
    if (used === null) continue
    const minutes = finiteNumber(slot.windowDurationMins)
    // primary / secondary の順序ではなく、窓の長さで 5h / 7d を判別する。
    const key: WindowKey | null =
      minutes === FIVE_HOUR_MINUTES ? 'fiveHour' : minutes === WEEKLY_MINUTES ? 'weekly' : null
    if (key === null || out[key] !== null) continue
    const resets = finiteNumber(slot.resetsAt)
    out[key] = { usedPercent: used, resetsAt: resets !== null && resets > 0 ? resets : null }
  }
  return out
}

/**
 * `account/rateLimits/read` の result から 5h / 7d を取り出す。
 * `rateLimitsByLimitId.codex` を優先し、枠が取れなければ `rateLimits` を使う。
 * accountId などの識別子には触れない（読まない）。
 */
export function parseRateLimits(result: unknown): Windows | null {
  if (!isObject(result)) return null
  const byId = result.rateLimitsByLimitId
  const candidates = [isObject(byId) ? byId.codex : undefined, result.rateLimits]
  for (const candidate of candidates) {
    const windows = readBucket(candidate)
    if (windows.fiveHour !== null || windows.weekly !== null) return windows
  }
  return null
}

// ---------------------------------------------------------------- 割合・色

export type Level = 'normal' | 'warn' | 'danger'

export function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)))
}

/** 0-74 通常、75-89 警告、90-100 危険。 */
export function levelOf(percent: number): Level {
  const p = clampPercent(percent)
  return p >= 90 ? 'danger' : p >= 75 ? 'warn' : 'normal'
}

// ---------------------------------------------------------------- 日時

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/**
 * unix 秒を OS のローカル時刻で整形する。例 `12/14 09:00`。
 * 現在と年が異なる場合は年を付ける（例 `2027/01/03 09:00`）。
 */
export function formatLocalDateTime(unixSeconds: number, nowMs: number): string {
  const d = new Date(unixSeconds * 1000)
  if (Number.isNaN(d.getTime())) return '不明'
  const base = `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return d.getFullYear() === new Date(nowMs).getFullYear() ? base : `${d.getFullYear()}/${base}`
}

function formatLocalMs(ms: number, nowMs: number): string {
  return formatLocalDateTime(ms / 1000, nowMs)
}

/**
 * リセットまでの残り時間を短く整形する。いずれも切り捨て。
 * 24 時間以上は日数（`あと3日`）、1 時間以上は時間（`あと23時間`）、1 時間未満は `あと1時間未満`。
 * リセット時刻が無い・不正、またはすでに過ぎている（残りが 0 以下）ときは null。
 */
export function formatRemaining(resetsAtMs: number | null, shownNowMs: number): string | null {
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs) || !Number.isFinite(shownNowMs)) return null
  const remainingMs = resetsAtMs - shownNowMs
  if (remainingMs <= 0) return null
  const hours = Math.floor(remainingMs / 3_600_000)
  if (hours >= 24) return `あと${Math.floor(hours / 24)}日`
  if (hours >= 1) return `あと${hours}時間`
  return 'あと1時間未満'
}

// ---------------------------------------------------------------- キャッシュ

/** ストアから読んだ値を検証し、許可したフィールドだけで組み直す。 */
export function sanitizeCache(value: unknown): Cache {
  if (!isObject(value) || value.v !== 1) return EMPTY_CACHE

  const windowOf = (raw: unknown): WindowUsage | null => {
    if (!isObject(raw)) return null
    const used = finiteNumber(raw.usedPercent)
    if (used === null) return null
    const resets = finiteNumber(raw.resetsAt)
    return { usedPercent: used, resetsAt: resets }
  }

  let lastSuccess: Snapshot | null = null
  if (isObject(value.lastSuccess)) {
    const at = finiteNumber(value.lastSuccess.fetchedAt)
    if (at !== null) {
      lastSuccess = {
        fiveHour: windowOf(value.lastSuccess.fiveHour),
        weekly: windowOf(value.lastSuccess.weekly),
        fetchedAt: at,
        seq: nonNegativeInteger(value.lastSuccess.seq),
      }
    }
  }

  let lastAttempt: Cache['lastAttempt'] = null
  if (isObject(value.lastAttempt)) {
    const at = finiteNumber(value.lastAttempt.at)
    const error = value.lastAttempt.error
    const known = error === 'cli-missing' || error === 'not-logged-in' || error === 'timeout' || error === 'failed'
    const rawReason = value.lastAttempt.reason
    const reason = REASONS.find(r => r === rawReason) ?? null
    if (at !== null) lastAttempt = { at, error: known ? error : null, reason: known && error === 'failed' ? reason : null }
  }

  return { v: 1, lastSuccess, lastAttempt, lockedAt: finiteNumber(value.lockedAt) }
}

/**
 * 取得結果をキャッシュへ反映する。ロックは解除する。
 * 試行時刻（再取得の抑止に使う）は取得開始の時刻、成功値の取得時刻は完了の時刻。
 */
export function applyOutcome(cache: Cache, outcome: FetchOutcome, finishedAt: number, startedAt: number = finishedAt): Cache {
  if (outcome.ok) {
    return {
      v: 1,
      lastSuccess: {
        fiveHour: outcome.fiveHour,
        weekly: outcome.weekly,
        fetchedAt: finishedAt,
        seq: (cache.lastSuccess?.seq ?? 0) + 1,
      },
      lastAttempt: { at: startedAt, error: null, reason: null },
      lockedAt: null,
    }
  }
  return {
    v: 1,
    lastSuccess: cache.lastSuccess,
    lastAttempt: { at: startedAt, error: outcome.kind, reason: outcome.kind === 'failed' ? (outcome.reason ?? null) : null },
    lockedAt: null,
  }
}

/** 直近の取得試行（成功・失敗とも）から、この時間が経つまでは再取得しない。周期（180 秒）より短く、周期の揺れ・位相差を吸収する。 */
export const MIN_GAP_MS = 175_000
/** 取得ロックの有効期間。異常時に永久にロックされないための上限。 */
export const LOCK_MS = 300_000

/** 時計の巻き戻りとして許容する幅。この範囲の未来にある値は、時計が追いつくまで有効として扱う。 */
export const MAX_SKEW_MS = 3_600_000

/** 未来側に MAX_SKEW を超えている値を、観測の継続によって回復させたか。 */
export type Recovered = { lock: boolean; attempt: boolean }

/**
 * 試行時刻 at が、いま now から見て「limit の間は有効」か。
 * 経過時間が負（時計が巻き戻った）の間は、有効として保護する。
 * MAX_SKEW を超えて未来にある値は、保持者が生きている可能性があるため、時計の量では回復させず、
 * 呼び出し側が「同じ値を一定時間観測し続けた」と判断したとき（recovered）にだけ無視する。
 */
function isWithin(now: number, at: number, limit: number, recovered: boolean): boolean {
  const age = now - at
  if (age < 0) return -age <= MAX_SKEW_MS || !recovered
  return age < limit
}

/**
 * ロックが有効か。壁時計の経過（LOCK_MS）だけでは失効させず、同じロックを連続して観測し続けた
 * （recovered）うえで、壁時計の経過が LOCK_MS 以上、または未来側 MAX_SKEW 超のときだけ失効とみなす。
 */
function isLockHeld(now: number, lockedAt: number, recovered: boolean): boolean {
  const age = now - lockedAt
  if (age < 0) return -age <= MAX_SKEW_MS || !recovered
  return age < LOCK_MS || !recovered
}

/**
 * 取得してよいか。直近の試行から 175 秒未満なら取得せず、共有したキャッシュを使う。
 * 別のセッションがロックを持っている間も取得しない（ロックは優先される）。
 */
export function shouldFetch(cache: Cache, now: number, recovered: Recovered = { lock: false, attempt: false }): boolean {
  if (cache.lockedAt !== null && isLockHeld(now, cache.lockedAt, recovered.lock)) return false
  if (cache.lastAttempt !== null && isWithin(now, cache.lastAttempt.at, MIN_GAP_MS, recovered.attempt)) return false
  return true
}

// ---------------------------------------------------------------- 表示用モデル

export type RingState = 'ok' | 'expired' | 'missing' | 'failed' | 'none'

export type RingView = {
  key: WindowKey
  /** 行に出す短いラベル（5h / 7d）。 */
  label: '5h' | '7d'
  state: RingState
  /** 表示する使用済み割合。ok のときだけ数値、それ以外は null（0% にしない）。 */
  percent: number | null
  level: Level | null
  /** `--%` の横に添える短い注記（期限切れ）。なければ null。 */
  note: string | null
  /** 7d の ok のときだけ付く、リセットまでの残り時間（例 `あと3日`）。ほかは null。 */
  remaining: string | null
  /** ホバーで見せる行。 */
  detail: string[]
}

export type UsageView = {
  rings: [RingView, RingView]
  /**
   * `[取得失敗]` などの短いラベル（0〜2 個）。優先順位は
   * 失敗の種別 > 期限切れ（失敗と重なるときは両方を並べる）、
   * 失敗なしでは 未取得 > 期限切れ > 一部未取得 のうち 1 つ。
   */
  tags: string[]
  /** タグのホバー詳細。 */
  tagDetail: string[]
}

export const STALE_FACTOR = 3

const FAILURE_LABEL: Record<FailureKind, string> = {
  'cli-missing': 'CLI未導入',
  'not-logged-in': '未ログイン',
  timeout: 'タイムアウト',
  failed: '取得失敗',
}

const FAILURE_DETAIL: Record<FailureKind, string[]> = {
  'cli-missing': ['Codex CLI（codex）が見つかりません。', 'インストールして PATH に追加してください。'],
  'not-logged-in': ['Codex にログインしていません。', 'ターミナルで codex login を実行してください。'],
  timeout: ['取得がタイムアウトしました。', '次回の更新で再試行します。'],
  failed: ['使用量の取得に失敗しました。', '次回の更新で再試行します。'],
}

const REASON_DETAIL: Record<FailureReason, string> = {
  'launch-refused': '原因: codex の起動を拒否されました（実行権限など）。',
  protocol: '原因: 応答が不正、またはエラー応答でした。',
  exited: '原因: 応答の前に codex が終了しました。',
}

const REASON_INCONSISTENT = '取得時刻が現在より未来です（時計の巻き戻りの可能性。最新値ではありません）'
const REASON_STALE = '最終成功から 9 分を超えました（最新値ではありません）'
const REASON_RESET = 'リセット時刻を過ぎました（再取得待ち）'

const TITLES: Record<WindowKey, string> = { fiveHour: '5時間使用量', weekly: '週間使用量' }
const LABELS: Record<WindowKey, '5h' | '7d'> = { fiveHour: '5h', weekly: '7d' }

function isExpired(snapshot: Snapshot, usage: WindowUsage, now: number, shownNow: number, intervalMs: number): boolean {
  // 取得時刻が現在より未来（時計の巻き戻り）のときは、巻き戻り量にかかわらず不整合として最新値にしない。
  const isInconsistent = snapshot.fetchedAt > now
  const isStale = isInconsistent || shownNow - snapshot.fetchedAt > STALE_FACTOR * intervalMs
  const isReset = usage.resetsAt !== null && usage.resetsAt * 1000 <= shownNow
  return isStale || isReset
}

function buildRing(key: WindowKey, cache: Cache, now: number, shownNow: number, intervalMs: number, hasFailed: boolean): RingView {
  const title = TITLES[key]
  const base = { key, label: LABELS[key], remaining: null }
  const snapshot = cache.lastSuccess

  if (snapshot === null) {
    return { ...base, state: 'none', percent: null, level: null, note: null, detail: [title, '未取得（--）'] }
  }

  const usage = snapshot[key]
  if (usage === null && !hasFailed) {
    // 応答に含まれなかった枠。通常行では描画しない（欠落の事実はラベルとホバーで示す）。
    return { ...base, state: 'missing', percent: null, level: null, note: null, detail: [title, '未取得（--）：応答に含まれませんでした'] }
  }
  if (usage === null) {
    return { ...base, state: 'failed', percent: null, level: null, note: null, detail: [title, '取得できていません（--）'] }
  }

  const used = clampPercent(usage.usedPercent)
  const when = formatLocalMs(snapshot.fetchedAt, now)

  if (hasFailed) {
    // 取得失敗時は通常行に値を出さない。直近の成功値は参考としてホバーだけに残す。
    return {
      ...base,
      state: 'failed',
      percent: null,
      level: null,
      note: null,
      detail: [title, '取得できていません（--）', `参考（最新値ではありません）：使用済み ${used}%（取得 ${when}）`],
    }
  }

  if (isExpired(snapshot, usage, now, shownNow, intervalMs)) {
    // 理由ごとに固定の文言を出す（優先順位: 取得時刻の不整合 > 鮮度期限 > リセット時刻）。
    const isInconsistent = snapshot.fetchedAt > now
    const isStale = shownNow - snapshot.fetchedAt > STALE_FACTOR * intervalMs
    const reason = isInconsistent ? REASON_INCONSISTENT : isStale ? REASON_STALE : REASON_RESET
    return {
      ...base,
      state: 'expired',
      percent: null,
      level: null,
      note: '期限切れ',
      detail: [
        title,
        reason,
        `最終取得：${when}`,
        `当時の使用済み：${used}%（参考）`,
      ],
    }
  }

  const reset = usage.resetsAt === null ? '不明' : formatLocalDateTime(usage.resetsAt, now)
  return {
    ...base,
    state: 'ok',
    percent: used,
    level: levelOf(used),
    note: null,
    // 残り時間は 7d だけ。resetsAt が無ければ出さない（ホバー側が「不明」を示す）。
    remaining: key === 'weekly' && usage.resetsAt !== null ? formatRemaining(usage.resetsAt * 1000, shownNow) : null,
    detail: [title, `使用済み：${used}% ／ 残り：${100 - used}%`, `リセット：${reset}`],
  }
}

/** キャッシュと現在時刻から、表示すべき内容を決める。 */
/**
 * now は実際の現在時刻（取得時刻が未来かの判定に使う）、shownNow は単調化した時刻（鮮度期限・リセット時刻の判定に使う。
 * 省略時は now）。
 */
export function buildView(cache: Cache, now: number, intervalMs: number, shownNow: number = now): UsageView {
  const error = cache.lastAttempt?.error ?? null
  const rings: [RingView, RingView] = [
    buildRing('fiveHour', cache, now, shownNow, intervalMs, error !== null),
    buildRing('weekly', cache, now, shownNow, intervalMs, error !== null),
  ]

  const snapshot = cache.lastSuccess
  const lastGood = snapshot === null ? [] : [`最終成功：${formatLocalMs(snapshot.fetchedAt, now)}`]
  // 直近の成功値のどれかが期限切れか（失敗中でも判定する）。
  const hasExpired =
    snapshot !== null &&
    ([snapshot.fiveHour, snapshot.weekly] as const).some(u => u !== null && isExpired(snapshot, u, now, shownNow, intervalMs))

  let tags: string[] = []
  let tagDetail: string[] = []

  if (error !== null) {
    tags = [FAILURE_LABEL[error]]
    const reason = error === 'failed' ? cache.lastAttempt?.reason ?? null : null
    tagDetail = [...FAILURE_DETAIL[error], ...(reason === null ? [] : [REASON_DETAIL[reason]]), ...lastGood]
    if (hasExpired) {
      // 失敗ラベルを先頭に置き、期限切れも隠さず並べる。
      tags.push('期限切れ')
      tagDetail.push('最終成功の値は期限切れです（最新値ではありません）。')
    }
  } else if (snapshot === null) {
    tags = ['未取得']
    tagDetail = ['まだ使用量を取得していません。']
  } else if (rings.some(r => r.state === 'expired')) {
    tags = ['期限切れ']
    tagDetail = ['値が古いため、最新値としては表示していません。', ...lastGood]
  } else if (rings.some(r => r.state === 'missing')) {
    tags = ['一部未取得']
    const names = rings.filter(r => r.state === 'missing').map(r => TITLES[r.key])
    tagDetail = [`${names.join('・')}は応答に含まれず、未取得です（表示していません）。`, ...lastGood]
  }

  if (error !== null && snapshot === null) {
    for (const ring of rings) ring.detail = [...ring.detail, `（${FAILURE_LABEL[error]}）`]
  }

  return { rings, tags, tagDetail }
}

// ---------------------------------------------------------------- 描画に使う時刻の単調化

/**
 * 描画用の時計の状態。観測した最大の現在時刻と、そのとき見ていた最終成功の識別（連番と取得時刻）。
 */
export type DisplayClock = { highWater: number; seq: number | null; fetchedAt: number | null }

export function newDisplayClock(): DisplayClock {
  return { highWater: 0, seq: null, fetchedAt: null }
}

/**
 * 期限判定に使う現在時刻。時計が少し巻き戻っても、期限切れの値が通常色へ戻らないよう、
 * 観測した最大の時刻より前には戻さない。新しい成功取得（連番が変わったキャッシュ）が入ったら、
 * その時点の現在時刻から数え直すので、永続的に期限切れのままにはならない。
 * 連番を持たない旧形式（0）のときだけ、取得時刻の違いも新しい取得とみなす。
 */
export function displayNow(clock: DisplayClock, cache: Cache, now: number): number {
  const snapshot = cache.lastSuccess
  if (snapshot !== null) {
    const seq = snapshot.seq ?? 0
    const isNew = seq !== clock.seq || (seq === 0 && snapshot.fetchedAt !== clock.fetchedAt)
    // 数え直すのは、新しい成功取得を確認したときだけ。読み取り失敗などで一時的に空のキャッシュが来ても、
    // 最大時刻は失わない。
    if (isNew) {
      clock.seq = seq
      clock.fetchedAt = snapshot.fetchedAt
      clock.highWater = now
    }
  }
  clock.highWater = Math.max(clock.highWater, now)
  return clock.highWater
}

// ---------------------------------------------------------------- Claude の使用量

/** Claude の 1 枠。resetsAt はミリ秒（API は ISO 8601。無い・不正なら null）。 */
export type ClaudeWindow = { usedPercent: number; resetsAtMs: number | null }

/** 取り出した Claude の 5h / 7d。枠が報告されていなければ null。 */
export type ClaudeWindows = { fiveHour: ClaudeWindow | null; weekly: ClaudeWindow | null }

/** 使う枠の kind（`$.session.usage()` の rateLimits の値）。 */
const CLAUDE_KINDS: Record<WindowKey, string> = { fiveHour: 'five_hour', weekly: 'seven_day' }

/**
 * `rateLimits` から 5h / 7d を kind の値で選ぶ（順序に依存しない）。spend_limit など、それ以外は無視する。
 * 割合が有限の数でない枠は未取得として扱う。同じ kind が複数あれば、先に現れた有効な方を採用する。
 */
export function parseClaudeLimits(rateLimits: unknown): ClaudeWindows {
  const out: ClaudeWindows = { fiveHour: null, weekly: null }
  if (!Array.isArray(rateLimits)) return out
  for (const entry of rateLimits) {
    if (!isObject(entry)) continue
    const key = (Object.keys(CLAUDE_KINDS) as WindowKey[]).find(k => CLAUDE_KINDS[k] === entry.kind)
    if (key === undefined || out[key] !== null) continue
    const used = finiteNumber(entry.percentUsed)
    if (used === null) continue
    const parsed = typeof entry.resetsAt === 'string' ? Date.parse(entry.resetsAt) : Number.NaN
    out[key] = { usedPercent: used, resetsAtMs: Number.isFinite(parsed) ? parsed : null }
  }
  return out
}

const CLAUDE_FAILED_DETAIL = ['Claude の使用量を取得できませんでした。', '次の描画で再試行します。']
const CLAUDE_NONE_DETAIL = [
  'Claude の使用量がまだ報告されていません。',
  '最初の API 応答の前、またはサブスクリプション以外のときは取得できません。',
]
const CLAUDE_RESET = 'リセット時刻を過ぎました（次の API 応答で更新されます）'

/**
 * Claude 側の表示内容を決める。windows が null のときは、取得の呼び出し自体が失敗したことを表す。
 * 表示規則（リング・色・ホバー・ラベル）は Codex と同じ。値の鮮度は API 応答の都度更新されるため、
 * 取得時刻による期限は持たず、枠のリセット時刻を過ぎたものだけを期限切れにする。
 */
export function buildClaudeView(windows: ClaudeWindows | null, now: number, expiry: number | ClaudeExpiry): UsageView {
  const keys: WindowKey[] = ['fiveHour', 'weekly']
  const isNone = windows === null || (windows.fiveHour === null && windows.weekly === null)

  const rings = keys.map((key): RingView => {
    const title = TITLES[key]
    const base = { key, label: LABELS[key], remaining: null }
    const usage = windows?.[key] ?? null
    // 数値のときは、その時刻以前のリセット時刻を期限切れとする。枠ごとの判定結果のときは、その結果に従う。
    const slotNow = typeof expiry === 'number' ? expiry : now
    const isExpired = (resetsAtMs: number | null) =>
      resetsAtMs !== null && (typeof expiry === 'number' ? resetsAtMs <= expiry : expiry[key])
    if (isNone) {
      return { ...base, state: 'none', percent: null, level: null, note: null, detail: [title, '未取得（--）'] }
    }
    if (usage === null) {
      return { ...base, state: 'missing', percent: null, level: null, note: null, detail: [title, '未取得（--）：応答に含まれませんでした'] }
    }
    const used = clampPercent(usage.usedPercent)
    // 期限判定はリセット時刻があるときだけ。無い枠は判定できないので、そのまま表示する。
    if (isExpired(usage.resetsAtMs)) {
      return {
        ...base,
        state: 'expired',
        percent: null,
        level: null,
        note: '期限切れ',
        detail: [title, CLAUDE_RESET, `当時の使用済み：${used}%（参考）`],
      }
    }
    const reset = usage.resetsAtMs === null ? '不明' : formatLocalMs(usage.resetsAtMs, now)
    return {
      ...base,
      state: 'ok',
      percent: used,
      level: levelOf(used),
      note: null,
      remaining: key === 'weekly' ? formatRemaining(usage.resetsAtMs, slotNow) : null,
      detail: [title, `使用済み：${used}% ／ 残り：${100 - used}%`, `リセット：${reset}`],
    }
  }) as [RingView, RingView]

  let tags: string[] = []
  let tagDetail: string[] = []
  if (isNone) {
    tags = ['未取得']
    tagDetail = windows === null ? CLAUDE_FAILED_DETAIL : CLAUDE_NONE_DETAIL
  } else {
    // 期限切れと欠落は両立する（片枠だけ報告され、その枠が期限切れ）。隠さず両方を並べる。
    if (rings.some(r => r.state === 'expired')) {
      tags.push('期限切れ')
      tagDetail.push('枠のリセット時刻を過ぎたため、最新値としては表示していません。', 'API の応答が来ると更新されます。')
    }
    if (rings.some(r => r.state === 'missing')) {
      tags.push('一部未取得')
      const names = rings.filter(r => r.state === 'missing').map(r => TITLES[r.key])
      tagDetail.push(`${names.join('・')}は応答に含まれず、未取得です（表示していません）。`)
    }
  }
  return { rings, tags, tagDetail }
}

/** 枠ごとの期限切れの判定結果。 */
export type ClaudeExpiry = Record<WindowKey, boolean>

/**
 * Claude の期限切れの記憶。枠（5h / 7d）ごとに、期限切れと判定した最大のリセット時刻（upTo）と、
 * 最後に見たリセット時刻（lastSeen。枠の欠落中にリセット時刻をまたいだ場合に、期限切れとして記録するため）を持つ。
 * Codex の取得成功とは独立に持つ（Codex の成功で Claude の期限切れが有効表示へ戻らないようにする）。
 */
export type ClaudeClock = Record<WindowKey, { upTo: number | null; lastSeen: number | null }>

export function newClaudeClock(): ClaudeClock {
  return { fiveHour: { upTo: null, lastSeen: null }, weekly: { upTo: null, lastSeen: null } }
}

/**
 * 枠ごとの期限切れを判定する。リセット時刻が「現在以前」または「すでに期限切れと判定した最大のリセット時刻以下」なら
 * 期限切れで、そう判定したら記憶を更新する。最後に見たリセット時刻が現在以前なら、枠が応答に無くても期限切れとして記録する。
 * 割合の変化、枠の欠落、空の応答、呼び出しの失敗、時計の巻き戻しの影響を受けず、より未来のリセット時刻を持つ
 * 新しい枠が来たときだけ有効に戻る。リセット時刻が無い枠は期限判定しない。
 */
export function claudeExpiry(clock: ClaudeClock, windows: ClaudeWindows | null, now: number): ClaudeExpiry {
  const out: ClaudeExpiry = { fiveHour: false, weekly: false }
  for (const key of ['fiveHour', 'weekly'] as const) {
    const slot = clock[key]
    if (slot.lastSeen !== null && slot.lastSeen <= now) slot.upTo = Math.max(slot.upTo ?? slot.lastSeen, slot.lastSeen)
    const resetsAtMs = windows?.[key]?.resetsAtMs ?? null
    if (resetsAtMs === null) continue
    slot.lastSeen = resetsAtMs
    if (resetsAtMs <= now || (slot.upTo !== null && resetsAtMs <= slot.upTo)) {
      out[key] = true
      slot.upTo = Math.max(slot.upTo ?? resetsAtMs, resetsAtMs)
    }
  }
  return out
}
