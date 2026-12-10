// 取得とキャッシュ管理。`codex app-server` を起動して使用量を 1 回読み、必ず終了させる。
// プロセス・ストア・時計は依存注入にして、テストでは実 codex を呼ばない。

import { EMPTY_CACHE, LOCK_MS, MAX_SKEW_MS, applyOutcome, parseRateLimits, sanitizeCache, shouldFetch } from './usage'
import type { Cache, FailureKind, FetchOutcome } from './usage'

export const CACHE_KEY = 'cache-v1'
/** 取得の周期。固定。 */
export const INTERVAL_MS = 180_000
/** 再描画の要求だけを行う周期（取得はしない）。 */
export const REDRAW_MS = 30_000
export const TIMEOUT_MS = 15_000
export const CLIENT_NAME = 'agent-usage'
export const CLIENT_VERSION = '0.1.0'
/** シェルを介さず argv で起動する。 */
export const CODEX_ARGV: readonly string[] = ['codex', 'app-server']

const MAX_LINE_CHARS = 1_000_000

export type Piece =
  | { stream: 'stdout' | 'stderr'; text: string }
  | { stream: 'stdout' | 'stderr'; base64: string }
  | { exit: { code: number | null } }

/** `$.process` のうち使う 4 つ。トークンの型は呼び出し側が決める。 */
export type ProcessPort<T> = {
  open(request: { argv: readonly string[] }): Promise<{ token: T }>
  send(args: { token: T; text: string }): Promise<void>
  read(args: { token: T; as?: 'text' }): Promise<Piece>
  close(args: { token: T }): Promise<void>
}

export type TimerPort = (ms: number, fn: () => void) => { cancel: () => void }

export type StorePort = {
  get(key: string, options: { isVersioned: true }): Promise<{ value: unknown; version: number }>
  set(key: string, value: unknown, options: { ifVersion: number }): Promise<{ isSet: boolean; version: number }>
}

// ---------------------------------------------------------------- 1 回の取得
//
// 失敗の分類は段階ごとに行う（生のエラー文言は保存・表示せず、固定のラベルだけにする）。
//   起動段階   : 実行ファイルが見つからない（ENOENT）だけが「CLI 未導入」。それ以外は取得失敗。
//   終了段階   : 応答前にプロセスが終了したら取得失敗。
//   RPC 段階   : エラー応答のとき、`account/read` の結果（account が null かつ requiresOpenaiAuth が true）
//                だけを根拠に「未ログイン」とする。それ以外（Method not found を含む）は取得失敗。

class ExitedError extends Error {}
class ProtocolError extends Error {}

type Reply = { id?: unknown; result?: unknown; error?: unknown }

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message
    return typeof message === 'string' ? message : ''
  }
  return typeof error === 'string' ? error : ''
}

/** 起動段階の失敗が「実行ファイルが見つからない」か。EACCES などは含めない。 */
export function isLaunchNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ENOENT' || /\bENOENT\b/.test(errorText(error))
}

async function converse<T>(
  port: ProcessPort<T>,
  state: { token: T | null; done: boolean },
): Promise<FetchOutcome> {
  let opened: { token: T }
  try {
    opened = await port.open({ argv: CODEX_ARGV })
  } catch (error) {
    return isLaunchNotFound(error)
      ? { ok: false, kind: 'cli-missing' }
      : { ok: false, kind: 'failed', reason: 'launch-refused' }
  }
  state.token = opened.token
  if (state.done) {
    // 起動完了前にタイムアウトした場合は、遅れて得たハンドルをここで閉じる。
    state.token = null
    await port.close({ token: opened.token }).catch(() => undefined)
    return { ok: false, kind: 'timeout' }
  }

  const token = opened.token
  let buffer = ''

  const nextReply = async (): Promise<Reply> => {
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line === '') continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          throw new ProtocolError('invalid json')
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new ProtocolError('invalid message')
        }
        return parsed as Reply
      }
      if (buffer.length > MAX_LINE_CHARS) throw new ProtocolError('line too long')

      const piece = await port.read({ token, as: 'text' })
      if ('exit' in piece) throw new ExitedError('exited')
      // stderr は読み捨てる（内容は判定にも保存にも使わない）。
      if ('text' in piece && piece.stream === 'stdout') buffer += piece.text
    }
  }

  const call = async (id: number): Promise<Reply> => {
    for (;;) {
      const reply = await nextReply()
      if (reply.id === id) return reply
      // id のない通知や他の応答は読み飛ばす。
    }
  }

  const sendLine = (message: unknown) => port.send({ token, text: `${JSON.stringify(message)}\n` })

  await sendLine({
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION } },
  })
  const init = await call(1)
  if (init.error !== undefined) return { ok: false, kind: 'failed', reason: 'protocol' }

  await sendLine({ method: 'initialized' })
  await sendLine({ id: 2, method: 'account/rateLimits/read' })
  const reply = await call(2)

  if (reply.error !== undefined) {
    // エラー応答の原因は、公式スキーマの認証状態で確かめる（account/read。トークン更新はしない）。
    await sendLine({ id: 3, method: 'account/read', params: { refreshToken: false } })
    const account = await call(3)
    const result = account.result as { account?: unknown; requiresOpenaiAuth?: unknown } | undefined
    const isLoggedOut =
      account.error === undefined && result?.account === null && result?.requiresOpenaiAuth === true
    return isLoggedOut ? { ok: false, kind: 'not-logged-in' } : { ok: false, kind: 'failed', reason: 'protocol' }
  }

  const windows = parseRateLimits(reply.result)
  if (windows === null) return { ok: false, kind: 'failed', reason: 'protocol' }
  return { ok: true, fiveHour: windows.fiveHour, weekly: windows.weekly }
}

/**
 * `codex app-server` を 1 回だけ起動して使用量を読む。
 * 成功・失敗・タイムアウト・早期終了のいずれでも、起動した子プロセスを必ず閉じる。
 */
export async function fetchRateLimits<T>(
  port: ProcessPort<T>,
  after: TimerPort,
  timeoutMs: number = TIMEOUT_MS,
): Promise<FetchOutcome> {
  const state: { token: T | null; done: boolean } = { token: null, done: false }
  const timer: { current: { cancel: () => void } | null } = { current: null }

  try {
    return await new Promise<FetchOutcome>(resolve => {
      timer.current = after(timeoutMs, () => resolve({ ok: false, kind: 'timeout' }))
      converse(port, state).then(resolve, error =>
        resolve({ ok: false, kind: 'failed', reason: error instanceof ExitedError ? 'exited' : 'protocol' }),
      )
    })
  } finally {
    state.done = true
    timer.current?.cancel()
    const token = state.token
    if (token !== null) {
      state.token = null
      try {
        await port.close({ token })
      } catch {
        // 既に終了している子プロセスの close 失敗は無視する。
      }
    }
  }
}

// ---------------------------------------------------------------- キャッシュ付きサービス

export type ServiceDeps<T> = {
  process: ProcessPort<T>
  store: StorePort
  after: TimerPort
  now: () => Promise<number>
  timeoutMs?: number
}

export type TickResult = 'fetched' | 'skipped' | 'busy' | 'disposed'

export type UsageService = {
  /** 必要なら 1 回取得してキャッシュを更新する。例外は外へ出さない。 */
  tick(): Promise<TickResult>
  /** 現在のキャッシュを読む。読めなければ空のキャッシュ。 */
  read(): Promise<Cache>
  /** 新しい codex は起動せず、追跡中の子の close 再試行と共有ロックの解除だけを行う。 */
  cleanup(): Promise<void>
  /** 起動中の子プロセスを閉じ、以後の取得を止める。 */
  dispose(): Promise<void>
}

/**
 * 実ホストで実測した「すでに終了した（または close 済みの）子への close」の拒否。
 * 先頭の `<Mod 名>: ` を除いた全文が、正規化（空白の整理・小文字化）後に完全一致する場合だけ、
 * 終了済みとみなす。類似の文言・部分一致は終了済みとみなさない。
 */
const ENDED_MESSAGE = 'process.close: takes a token this hooks module holds open (host check)'

export function isEndedRejection(error: unknown): boolean {
  const text = errorText(error).replace(/\s+/g, ' ').trim().toLowerCase()
  return text.replace(/^[a-z0-9_.-]+: /, '') === ENDED_MESSAGE
}

export const MAX_CLOSE_ATTEMPTS = 3

/** 子プロセスの追跡: 起動要求中（isOpen=false）→ 起動済み（isOpen=true）→ close 確認で削除。 */
type Tracked<T> = { token: T | undefined; isOpen: boolean }

export function createUsageService<T>(deps: ServiceDeps<T>): UsageService {
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS
  // 追跡中の子。ここが空（すべて close を確認済み）のときだけ、新しい codex を起動する。
  const live = new Set<Tracked<T>>()
  // 取得権（ロック）を握っている書き込みの版。close が確認できるまで解除しない。
  // base: 取得前のキャッシュ、launched: 実際に子の起動を要求したか（起動していなければ試行時刻を残さない）、
  // attempted: 起動した場合に残す内容。
  let lock: { base: Cache; attempted: Cache; launched: boolean; version: number } | null = null
  let running = false
  let disposed = false
  // 未来側に MAX_SKEW を超えた値を、同じ値のまま観測し続けた回数（時計の巻き戻りに左右されない回復の根拠）。
  const watched = {
    lock: { at: null as number | null, count: 0 },
    attempt: { at: null as number | null, count: 0 },
  }
  /** 同じ値を、周期 × (回数 - 1) が LOCK_MS 以上になるまで観測し続けたら true。 */
  function observe(w: { at: number | null; count: number }, at: number | null, now: number, onlyFuture: boolean): boolean {
    if (at === null || (onlyFuture && at - now <= MAX_SKEW_MS)) {
      w.at = null
      w.count = 0
      return false
    }
    if (w.at === at) w.count += 1
    else {
      w.at = at
      w.count = 1
    }
    return (w.count - 1) * INTERVAL_MS >= LOCK_MS
  }

  /** 終了を確認できたら true。確認できない失敗は false（追跡を続ける）。 */
  async function closeConfirmed(token: T | undefined): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_CLOSE_ATTEMPTS; attempt++) {
      try {
        await deps.process.close({ token: token as T })
        return true
      } catch (error) {
        if (isEndedRejection(error)) return true
      }
    }
    return false
  }

  /** 追跡中の子を閉じ直す。すべて確認できたら、握っているロックを解除する。 */
  async function settle(): Promise<void> {
    for (const entry of [...live]) {
      if (entry.isOpen && (await closeConfirmed(entry.token))) live.delete(entry)
    }
    await releaseLock()
  }

  /**
   * 追跡中の子がなければ、所有している版を指定して共有ロックを解除する。
   * 書き込みが拒否・失敗した間は版を保持して次の機会に再試行し、解除の成功、または
   * 版の不一致（他のセッションが取得済み＝所有権の喪失）を確認したときだけ手放す。
   */
  async function releaseLock(): Promise<void> {
    const held = lock
    if (held === null || live.size > 0) return
    const keep = held.launched ? held.attempted : held.base
    try {
      const written = await deps.store.set(CACHE_KEY, { ...keep, lockedAt: null }, { ifVersion: held.version })
      if (written.isSet) {
        if (lock === held) lock = null
        return
      }
      // 拒否の理由が版の不一致か、書き込み自体の一時的な失敗かを、現在の版で見分ける。
      const current = await deps.store.get(CACHE_KEY, { isVersioned: true })
      if (current.version !== held.version && lock === held) lock = null
    } catch {
      // 版を保持したまま、次の周期・停止時に再試行する。ロックは期限でも失効する。
    }
  }

  const tracked: ProcessPort<T> = {
    async open(request) {
      const entry: Tracked<T> = { token: undefined, isOpen: false }
      live.add(entry)
      let opened: { token: T }
      try {
        opened = await deps.process.open(request)
      } catch (error) {
        live.delete(entry)
        // 取得が終わった後（タイムアウト・停止の後）に拒否された場合は、最後の追跡が消えた時点でロックも解除する。
        if (!running) await settle().catch(() => undefined)
        throw error
      }
      entry.token = opened.token
      entry.isOpen = true
      if (disposed) {
        if (await closeConfirmed(opened.token)) live.delete(entry)
        // 遅れて完了した open の後始末: 最後の追跡が消えたら、ここでロックも解除する。
        await settle().catch(() => undefined)
        throw new Error('disposed')
      }
      return opened
    },
    send: args => deps.process.send(args),
    read: args => deps.process.read(args),
    async close({ token }) {
      // 失敗しても投げず、追跡を残して次の周期・dispose で再試行する。
      const entry = [...live].find(e => e.isOpen && e.token === token)
      if ((await closeConfirmed(token)) && entry !== undefined) live.delete(entry)
      // 取得が終わった後に遅れて終了を確認した場合は、最後の子ならここでロックも解除する。
      if (!running) await releaseLock()
    },
  }

  async function readVersioned(): Promise<{ cache: Cache; version: number }> {
    const held = await deps.store.get(CACHE_KEY, { isVersioned: true })
    return { cache: sanitizeCache(held.value), version: held.version }
  }

  return {
    async read() {
      try {
        return (await readVersioned()).cache
      } catch {
        return EMPTY_CACHE
      }
    },

    async tick() {
      if (disposed) return 'disposed'
      if (running) return 'busy'
      running = true
      try {
        await settle()
        // 終了が確認できていない子が残る間は、新しい codex を起動しない（ロックも保持される）。
        if (live.size > 0 || lock !== null) return 'skipped'

        const startedAt = await deps.now()
        const held = await readVersioned()
        const recovered = {
          lock: observe(watched.lock, held.cache.lockedAt, startedAt, false),
          attempt: observe(watched.attempt, held.cache.lastAttempt?.at ?? null, startedAt, true),
        }
        if (!shouldFetch(held.cache, startedAt, recovered)) return 'skipped'

        // 取得権（ロック）と試行時刻を、同じ版つきの書き込みで取る。
        // 試行時刻は、起動後に停止して結果を保存できなくても、他のセッションの再取得を抑えるために残す。
        const lockedCache: Cache = {
          ...held.cache,
          lastAttempt: { at: startedAt, error: held.cache.lastAttempt?.error ?? null, reason: held.cache.lastAttempt?.reason ?? null },
          lockedAt: startedAt,
        }
        const claim = await deps.store.set(CACHE_KEY, lockedCache, { ifVersion: held.version })
        if (!claim.isSet) return 'skipped'
        lock = { base: held.cache, attempted: lockedCache, launched: false, version: claim.version }
        // 取得権を得る間に停止された場合は、子を起動せず、finally で版を一致させてロックを解除する。
        if (disposed) return 'disposed'

        lock.launched = true // 以後は起動を要求したものとして扱う
        const outcome = await fetchRateLimits(tracked, deps.after, timeoutMs)
        if (disposed) return 'disposed'

        // 結果の保存とロックの解除は別に扱う。close が未確認なら、結果は保存してもロックは保持する。
        const finishedAt = await deps.now()
        const result = applyOutcome(held.cache, outcome, finishedAt, startedAt)
        const isClosed = live.size === 0
        const toWrite: Cache = isClosed ? result : { ...result, lockedAt: startedAt }
        const saved = await deps.store.set(CACHE_KEY, toWrite, { ifVersion: lock.version })
        if (!saved.isSet) {
          // 取得権を失っていた（ロック失効後に別セッションが取得した）。何も書かずに終える。
          lock = null
          return 'skipped'
        }
        lock = isClosed ? null : { base: held.cache, attempted: toWrite, launched: true, version: saved.version }
        return 'fetched'
      } catch {
        return disposed ? 'disposed' : 'skipped'
      } finally {
        running = false
        try {
          await settle() // close が確認できていれば、ロックをここで解除する
        } catch {
          // 次の周期で再試行する。
        }
      }
    },

    async cleanup() {
      if (disposed || running) return
      try {
        await settle()
      } catch {
        // 次の周期で再試行する。
      }
    },

    async dispose() {
      disposed = true
      await settle()
    },
  }
}
