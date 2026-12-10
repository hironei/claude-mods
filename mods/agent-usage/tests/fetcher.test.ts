import { expect, test } from 'claude-code/testing'

import {
  CACHE_KEY,
  CODEX_ARGV,
  MAX_CLOSE_ATTEMPTS,
  isEndedRejection,
  createUsageService,
  fetchRateLimits,
} from '../hooks/lib/fetcher'
import type { Piece, ProcessPort, StorePort, TimerPort, UsageService } from '../hooks/lib/fetcher'
import { EMPTY_CACHE } from '../hooks/lib/usage'
import type { Cache } from '../hooks/lib/usage'

// ------------------------------------------------------------ 偽の codex プロセス

type Token = { n: number }
type Message = { id?: number; method?: string }

type FakeOptions = {
  /** open が失敗する。 */
  openError?: unknown
  /** 受け取った行への応答（stdout に流す文字列）。 */
  reply?: (message: Message) => string[]
  /** 応答を細切れにして流す。 */
  chunk?: number
  /** 何も返さずに固まる。 */
  hang?: boolean
  /** 応答の代わりに終了する。 */
  exitWith?: { stderr: string }
  /** true の間、open は保留される（releaseOpen で完了）。 */
  gateOpen?: boolean
  /** true の間、応答は保留される（releaseReplies で流れる）。 */
  holdReplies?: boolean
  /** close が失敗する回数（その後は成功）。-1 なら常に失敗。 */
  closeFailures?: number
  closeError?: unknown
}

function okReplies(result: unknown): (message: Message) => string[] {
  return message => {
    if (message.id === 1) return [`${JSON.stringify({ id: 1, result: { userAgent: 'x' } })}\n`]
    if (message.id === 2) return [`${JSON.stringify({ id: 2, result })}\n`]
    return []
  }
}

function makeFake(options: FakeOptions = {}) {
  const sent: Message[] = []
  const opened: Token[] = []
  const closed: Token[] = []
  const queue: Piece[] = []
  let waiter: { resolve: (piece: Piece) => void; reject: (error: Error) => void } | null = null
  let isClosed = false
  let openArgv: readonly string[] = []
  let gate: (() => void) | null = null
  let holding = options.holdReplies === true
  const held: Piece[] = []
  let closeFailuresLeft = options.closeFailures ?? 0
  const closeAttempts: Token[] = []

  const push = (piece: Piece) => {
    if (holding && 'stream' in piece && piece.stream === 'stdout') {
      held.push(piece)
      return
    }
    if (waiter !== null) {
      const w = waiter
      waiter = null
      w.resolve(piece)
    } else queue.push(piece)
  }

  const port: ProcessPort<Token> = {
    async open(request) {
      openArgv = request.argv
      if (options.openError !== undefined) throw options.openError
      if (options.gateOpen) await new Promise<void>(resolve => (gate = resolve))
      const token = { n: opened.length + 1 }
      opened.push(token)
      return { token }
    },
    async send({ text }) {
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        const message = JSON.parse(line) as Message
        sent.push(message)
        if (options.hang) continue
        if (options.exitWith !== undefined) {
          push({ stream: 'stderr', text: options.exitWith.stderr })
          push({ exit: { code: 1 } })
          continue
        }
        for (const out of options.reply?.(message) ?? []) {
          if (options.chunk === undefined) push({ stream: 'stdout', text: out })
          else for (let i = 0; i < out.length; i += options.chunk) push({ stream: 'stdout', text: out.slice(i, i + options.chunk) })
        }
      }
    },
    read() {
      const next = queue.shift()
      if (next !== undefined) return Promise.resolve(next)
      if (isClosed) return Promise.reject(new Error('closed'))
      return new Promise<Piece>((resolve, reject) => {
        waiter = { resolve, reject }
      })
    },
    async close({ token }) {
      closeAttempts.push(token)
      if (closeFailuresLeft !== 0) {
        if (closeFailuresLeft > 0) closeFailuresLeft -= 1
        throw options.closeError ?? new Error('close failed: permission denied')
      }
      closed.push(token)
      isClosed = true
      if (waiter !== null) {
        const w = waiter
        waiter = null
        w.reject(new Error('closed'))
      }
    },
  }

  const releaseOpen = () => gate?.()
  const releaseReplies = () => {
    holding = false
    for (const piece of held.splice(0)) push(piece)
  }

  const setCloseFailures = (n: number) => {
    closeFailuresLeft = n
  }

  return { port, sent, opened, closed, closeAttempts, setCloseFailures, push, releaseOpen, releaseReplies, get argv() { return openArgv } }
}

/** 手動で発火させるタイマー。 */
function makeTimers() {
  const pending: Array<{ fn: () => void; cancelled: boolean }> = []
  const after: TimerPort = (_ms, fn) => {
    const entry = { fn, cancelled: false }
    pending.push(entry)
    return { cancel: () => void (entry.cancelled = true) }
  }
  return {
    after,
    fire: () => pending.forEach(t => !t.cancelled && t.fn()),
    activeCount: () => pending.filter(t => !t.cancelled).length,
  }
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const result = {
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 76, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
    credits: { id: 'credit-secret-id' },
    accountId: 'acct-secret-id',
  },
}

// ------------------------------------------------------------ fetchRateLimits

test('正常系: argv で起動し、初期化 → initialized → 取得の順に送り、必ず閉じる', async () => {
  const fake = makeFake({ reply: okReplies(result) })
  const timers = makeTimers()
  const outcome = await fetchRateLimits(fake.port, timers.after)

  expect(outcome).toEqual({
    ok: true,
    fiveHour: { usedPercent: 22, resetsAt: 1_800_000_000 },
    weekly: { usedPercent: 76, resetsAt: 1_800_500_000 },
  })
  expect(fake.argv).toEqual([...CODEX_ARGV])
  expect(fake.argv).toEqual(['codex', 'app-server'])
  expect(fake.sent.map(m => m.method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read'])
  expect(fake.closed.length).toBe(1)
  expect(timers.activeCount()).toBe(0)
  // 結果にも識別子は含まれない。
  expect(JSON.stringify(outcome)).not.toContain('acct-secret-id')
  expect(JSON.stringify(outcome)).not.toContain('credit-secret-id')
})

test('応答が途中で細切れでも読める。通知行は読み飛ばす', async () => {
  const replies = okReplies(result)
  const fake = makeFake({
    chunk: 7,
    reply: message =>
      message.id === 1 ? [`${JSON.stringify({ method: 'notice', params: {} })}\n`, ...replies(message)] : replies(message),
  })
  const outcome = await fetchRateLimits(fake.port, makeTimers().after)
  expect(outcome.ok).toBe(true)
  expect(fake.closed.length).toBe(1)
})

test('順序入れ替えの応答（secondary が 5h）でも正しく割り当てる', async () => {
  const swapped = {
    rateLimits: {
      primary: { usedPercent: 76, windowDurationMins: 10080, resetsAt: 5 },
      secondary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 6 },
    },
  }
  const fake = makeFake({ reply: okReplies(swapped) })
  const outcome = await fetchRateLimits(fake.port, makeTimers().after)
  expect(outcome.ok && outcome.fiveHour?.usedPercent).toBe(22)
  expect(outcome.ok && outcome.weekly?.usedPercent).toBe(76)
})

test('起動段階: 実行ファイルが見つからない（ENOENT）だけが CLI 未導入', async () => {
  const byMessage = makeFake({
    openError: new Error("ENOENT: Command 'codex' not found or is in an unsafe location (current directory)"),
  })
  expect(await fetchRateLimits(byMessage.port, makeTimers().after)).toEqual({ ok: false, kind: 'cli-missing' })
  expect(byMessage.opened.length).toBe(0)

  const byCode = makeFake({ openError: Object.assign(new Error('spawn failed'), { code: 'ENOENT' }) })
  expect(await fetchRateLimits(byCode.port, makeTimers().after)).toEqual({ ok: false, kind: 'cli-missing' })
})

test('起動段階: EACCES など原因不明の拒否は CLI 未導入にしない', async () => {
  for (const error of [
    Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    new Error('spawn denied by policy'),
    new Error("'codex' is not recognized"),
    'plain string',
  ]) {
    const fake = makeFake({ openError: error })
    expect(await fetchRateLimits(fake.port, makeTimers().after)).toEqual({ ok: false, kind: 'failed', reason: 'launch-refused' })
  }
})

/** id 1 は成功、id 2 はエラー、id 3（account/read）は渡された応答。 */
function rpcErrorThen(accountResult: unknown, message2 = 'boom'): (message: Message) => string[] {
  return message => {
    if (message.id === 1) return [`${JSON.stringify({ id: 1, result: {} })}\n`]
    if (message.id === 2) return [`${JSON.stringify({ id: 2, error: { code: -32600, message: message2 } })}\n`]
    if (message.id === 3) return [`${JSON.stringify({ id: 3, result: accountResult })}\n`]
    return []
  }
}

test('RPC 段階: account/read が「アカウントなし・認証が必要」を返したときだけ未ログイン', async () => {
  const fake = makeFake({ reply: rpcErrorThen({ account: null, requiresOpenaiAuth: true }) })
  const outcome = await fetchRateLimits(fake.port, makeTimers().after)
  expect(outcome).toEqual({ ok: false, kind: 'not-logged-in' })
  expect(fake.sent.map(m => m.method)).toEqual([
    'initialize',
    'initialized',
    'account/rateLimits/read',
    'account/read',
  ])
  expect(fake.closed.length).toBe(1)
})

test('RPC 段階: エラー文言に log in / token / not found が含まれても、文言では分類しない', async () => {
  const loggedIn = { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true }
  for (const text of ['Please log in', 'invalid token', 'Method not found', 'codex not found', '401 unauthorized']) {
    const fake = makeFake({ reply: rpcErrorThen(loggedIn, text) })
    expect(await fetchRateLimits(fake.port, makeTimers().after)).toEqual({ ok: false, kind: 'failed', reason: 'protocol' })
    expect(fake.closed.length).toBe(1)
  }
  // 認証不要のアカウント（account なしでも requiresOpenaiAuth が false）は未ログインではない。
  const noAuth = makeFake({ reply: rpcErrorThen({ account: null, requiresOpenaiAuth: false }) })
  expect(await fetchRateLimits(noAuth.port, makeTimers().after)).toEqual({ ok: false, kind: 'failed', reason: 'protocol' })
})

test('RPC 段階: Method not found（rateLimits 未対応の古い CLI）は CLI 未導入にしない', async () => {
  const fake = makeFake({
    reply: message =>
      message.id === 2
        ? [`${JSON.stringify({ id: 2, error: { code: -32601, message: 'Method not found' } })}\n`]
        : message.id === 3
          ? [`${JSON.stringify({ id: 3, error: { code: -32601, message: 'Method not found' } })}\n`]
          : okReplies(result)(message),
  })
  expect(await fetchRateLimits(fake.port, makeTimers().after)).toEqual({ ok: false, kind: 'failed', reason: 'protocol' })
})

test('初期化段階のエラー応答は failed', async () => {
  const fake = makeFake({
    reply: message => (message.id === 1 ? [`${JSON.stringify({ id: 1, error: { code: 1, message: 'x' } })}\n`] : []),
  })
  expect(await fetchRateLimits(fake.port, makeTimers().after)).toEqual({ ok: false, kind: 'failed', reason: 'protocol' })
  expect(fake.closed.length).toBe(1)
})

test('不正な JSON は failed。閉じる', async () => {
  const fake = makeFake({ reply: () => ['this is not json\n'] })
  const outcome = await fetchRateLimits(fake.port, makeTimers().after)
  expect(outcome).toEqual({ ok: false, kind: 'failed', reason: 'protocol' })
  expect(fake.closed.length).toBe(1)
})

test('rateLimits を含まない応答は failed', async () => {
  const fake = makeFake({ reply: okReplies({ unexpected: true }) })
  const outcome = await fetchRateLimits(fake.port, makeTimers().after)
  expect(outcome).toEqual({ ok: false, kind: 'failed', reason: 'protocol' })
  expect(fake.closed.length).toBe(1)
})

test('終了段階: 応答前の早期終了は failed。stderr の文言では分類しない', async () => {
  for (const stderr of ['boom', 'Not logged in. Please run codex login.']) {
    const fake = makeFake({ exitWith: { stderr } })
    expect(await fetchRateLimits(fake.port, makeTimers().after)).toEqual({ ok: false, kind: 'failed', reason: 'exited' })
    expect(fake.closed.length).toBe(1)
  }
})

test('タイムアウト: 応答がなければ timeout を返し、子プロセスを閉じる', async () => {
  const fake = makeFake({ hang: true })
  const timers = makeTimers()
  const pending = fetchRateLimits(fake.port, timers.after, 15_000)
  await flush()
  timers.fire()
  expect(await pending).toEqual({ ok: false, kind: 'timeout' })
  await flush()
  expect(fake.opened.length).toBe(1)
  expect(fake.closed.length).toBe(1)
})

test('起動途中のタイムアウト: 返却後に open が完了しても、遅れて得たハンドルを閉じる', async () => {
  const fake = makeFake({ hang: true, gateOpen: true })
  const timers = makeTimers()
  const pending = fetchRateLimits(fake.port, timers.after)
  await flush()
  expect(fake.opened.length).toBe(0) // open はまだ完了していない
  timers.fire()
  expect(await pending).toEqual({ ok: false, kind: 'timeout' })
  expect(fake.closed.length).toBe(0) // この時点では閉じるものがない

  fake.releaseOpen() // 遅れて open が完了する
  await flush()
  expect(fake.opened.length).toBe(1)
  expect(fake.closed).toEqual([fake.opened[0]]) // 遅れて得たそのハンドルが閉じられた
})

// ------------------------------------------------------------ サービス（キャッシュ共有）

function makeStore(initial?: unknown) {
  const map = new Map<string, { value: unknown; version: number }>()
  if (initial !== undefined) map.set(CACHE_KEY, { value: initial, version: 1 })
  const store: StorePort = {
    async get(key) {
      return map.get(key) ?? { value: undefined, version: 0 }
    },
    async set(key, value, { ifVersion }) {
      const current = map.get(key) ?? { value: undefined, version: 0 }
      if (current.version !== ifVersion) return { isSet: false, version: current.version }
      const next = { value: JSON.parse(JSON.stringify(value)), version: current.version + 1 }
      map.set(key, next)
      return { isSet: true, version: next.version }
    },
  }
  return { store, map }
}

function serviceFor(fake: ReturnType<typeof makeFake>, store: StorePort, clock: { now: number }, timers = makeTimers()) {
  return createUsageService({
    process: fake.port,
    store,
    after: timers.after,
    now: async () => clock.now,
    timeoutMs: 15_000,
  })
}

const stored = (map: Map<string, { value: unknown; version: number }>) => map.get(CACHE_KEY)!.value as Cache

test('サービス: 取得結果をキャッシュへ書き、ロックを外す。識別子は書かない', async () => {
  const fake = makeFake({ reply: okReplies(result) })
  const { store, map } = makeStore()
  const service = serviceFor(fake, store, { now: 1_000_000 })

  expect(await service.tick()).toBe('fetched')
  const saved = stored(map)
  expect(saved.lastSuccess?.fiveHour).toEqual({ usedPercent: 22, resetsAt: 1_800_000_000 })
  expect(saved.lastSuccess?.fetchedAt).toBe(1_000_000)
  expect(saved.lockedAt).toBe(null)
  expect(JSON.stringify(saved)).not.toContain('acct-secret-id')
  expect(JSON.stringify(saved)).not.toContain('credit-secret-id')
  expect(fake.closed.length).toBe(1)
})

test('サービス: 直近の試行から 175 秒未満ならプロセスを起動しない', async () => {
  const fake = makeFake({ reply: okReplies(result) })
  const { store } = makeStore()
  const clock = { now: 1_000_000 }
  const service = serviceFor(fake, store, clock)

  await service.tick()
  clock.now += 174_999
  expect(await service.tick()).toBe('skipped')
  expect(fake.opened.length).toBe(1)
  clock.now += 1
  expect(await service.tick()).toBe('fetched')
  expect(fake.opened.length).toBe(2)
})

test('サービス: 別セッションの取得が新しければ、そのキャッシュを共有する', async () => {
  const shared: Cache = {
    v: 1,
    lastSuccess: { fiveHour: { usedPercent: 3, resetsAt: 9 }, weekly: null, fetchedAt: 990_000 },
    lastAttempt: { at: 990_000, error: null },
    lockedAt: null,
  }
  const { store } = makeStore(shared)
  const fake = makeFake({ reply: okReplies(result) })
  const service = serviceFor(fake, store, { now: 1_000_000 })

  expect(await service.tick()).toBe('skipped')
  expect(fake.opened.length).toBe(0)
  expect((await service.read()).lastSuccess?.fiveHour?.usedPercent).toBe(3)
})

test('サービス: 別セッションのロックは、5 分の経過と同じロックの 3 回の観測の両方がそろうまで有効', async () => {
  const locked: Cache = { ...EMPTY_CACHE, lockedAt: 800_000 }
  const { store } = makeStore(locked)
  const fake = makeFake({ reply: okReplies(result) })
  const clock = { now: 1_000_000 } // ロックから 200 秒
  const svc = serviceFor(fake, store, clock)
  expect(await svc.tick()).toBe('skipped')
  clock.now += 180_000 // 380 秒（5 分を超えているが、観測は 2 回目）
  expect(await svc.tick()).toBe('skipped')
  expect(fake.opened.length).toBe(0)
  clock.now += 180_000 // 3 回目の観測
  expect(await svc.tick()).toBe('fetched')
})

test('サービス: 前回が実行中なら次をスキップする', async () => {
  const fake = makeFake({ hang: true })
  const timers = makeTimers()
  const { store } = makeStore()
  const service = serviceFor(fake, store, { now: 1_000_000 }, timers)

  const first = service.tick()
  await flush()
  expect(await service.tick()).toBe('busy')
  timers.fire()
  expect(await first).toBe('fetched')
  expect(fake.closed.length).toBe(1)
  expect((await service.read()).lastAttempt?.error).toBe('timeout')
})

test('サービス: 失敗は種別つきで記録し、古い成功値は保つ', async () => {
  const previous: Cache = {
    v: 1,
    lastSuccess: { fiveHour: { usedPercent: 3, resetsAt: 9 }, weekly: null, fetchedAt: 500_000 },
    lastAttempt: { at: 500_000, error: null },
    lockedAt: null,
  }
  const { store } = makeStore(previous)
  const fake = makeFake({ openError: new Error('spawn codex ENOENT') })
  const service = serviceFor(fake, store, { now: 1_000_000 })

  expect(await service.tick()).toBe('fetched')
  const saved = await service.read()
  expect(saved.lastAttempt).toMatchObject({ at: 1_000_000, error: 'cli-missing' })
  expect(saved.lastSuccess?.fetchedAt).toBe(500_000)
  expect(saved.lockedAt).toBe(null)
})

test('サービス: dispose は起動中の子プロセスを閉じ、以後は取得しない', async () => {
  const fake = makeFake({ hang: true })
  const { store } = makeStore()
  const service = serviceFor(fake, store, { now: 1_000_000 })

  const running = service.tick()
  await flush()
  expect(fake.opened.length).toBe(1)
  await service.dispose()
  expect(fake.closed.length).toBeGreaterThanOrEqual(1)
  await running
  expect(await service.tick()).toBe('disposed')
  expect(fake.opened.length).toBe(1)
})

test('サービス: ストアが壊れていても例外を外へ出さない', async () => {
  const broken: StorePort = {
    async get() {
      throw new Error('store down')
    },
    async set() {
      throw new Error('store down')
    },
  }
  const fake = makeFake({ reply: okReplies(result) })
  const service = serviceFor(fake, broken, { now: 1_000_000 })
  expect(await service.tick()).toBe('skipped')
  expect(await service.read()).toEqual(EMPTY_CACHE)
  expect(fake.opened.length).toBe(0)
})

// ------------------------------------------------------------ 複数セッションの取得スケジュール

const answer = (fiveHour: number) => ({
  rateLimits: {
    primary: { usedPercent: fiveHour, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
  },
})

/**
 * 複数のセッションを、位相をずらした 180 秒周期で動かし、codex の起動時刻（秒）を集める。
 * durationSec は 1 回の取得にかかる時間。jitterSec は各周期の起動時刻の揺れ（±）。
 */
async function runSchedule(options: { sessions: number; stepSec: number; cycles: number; durationSec: number; jitterSec?: number }) {
  const { store } = makeStore()
  const clock = { now: 0 }
  const starts: number[] = []
  const services = Array.from({ length: options.sessions }, () => {
    const fake = makeFake({ reply: okReplies(answer(10)) })
    const original = fake.port.open
    fake.port.open = async request => {
      starts.push(clock.now / 1000)
      clock.now += options.durationSec * 1000 // 取得に時間がかかる
      return original(request)
    }
    return serviceFor(fake, store, clock)
  })
  const events: Array<{ t: number; service: (typeof services)[number] }> = []
  services.forEach((service, i) => {
    for (let c = 0; c < options.cycles; c++) {
      const jitter = options.jitterSec === undefined ? 0 : (c % 2 === 0 ? 1 : -1) * options.jitterSec
      events.push({ t: i * options.stepSec + c * 180 + jitter, service })
    }
  })
  events.sort((x, y) => x.t - y.t)
  for (const { t, service } of events) {
    clock.now = Math.max(clock.now, t * 1000)
    await service.tick()
  }
  return starts
}

const lastTick = (cycles: number, sessions: number, step: number) => (cycles - 1) * 180 + (sessions - 1) * step

for (const durationSec of [0, 12]) {
  test(`位相を 30 秒ずつずらした 6 セッション × 12 周期（取得所要 ${durationSec} 秒）でも、全体の取得は約 180 秒に 1 回`, async () => {
    const starts = await runSchedule({ sessions: 6, stepSec: 30, cycles: 12, durationSec })
    const span = lastTick(12, 6, 30)
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(175)
    expect(starts.length).toBeGreaterThanOrEqual(Math.floor(span / 180))
    expect(starts.length).toBeLessThanOrEqual(Math.ceil(span / 180) + 1)
  })
}

test('位相が 90 秒ずれた 2 セッション（A: 0,180,… / B: 90,270,…）でも、全体の取得間隔は約 180 秒', async () => {
  const starts = await runSchedule({ sessions: 2, stepSec: 90, cycles: 4, durationSec: 0 })
  expect(starts).toEqual([0, 180, 360, 540])
})

test('単一セッションの自分の周期（180 秒）は、取得時間・時計の揺れ（±2 秒）があってもスキップされない', async () => {
  for (const durationSec of [0, 15]) {
    const starts = await runSchedule({ sessions: 1, stepSec: 0, cycles: 10, durationSec, jitterSec: 2 })
    expect(starts.length).toBe(10)
  }
})

test('同時に取得を要求しても、共有ストアの 2 つのサービスで codex の起動は 1 回だけ', async () => {
  const { store } = makeStore()
  const clock = { now: 1_000_000 }
  const fakeA = makeFake({ reply: okReplies(result) })
  const fakeB = makeFake({ reply: okReplies(result) })
  const results = await Promise.all([serviceFor(fakeA, store, clock).tick(), serviceFor(fakeB, store, clock).tick()])
  expect([...results].sort()).toEqual(['fetched', 'skipped'])
  expect(fakeA.opened.length + fakeB.opened.length).toBe(1)
})

/** B を 3 周期（180 秒ごと）動かす。最初の 2 回はロックのため見送り、3 回目で回復する。 */
async function tickThrice(b: UsageService, clock: { now: number }) {
  expect(await b.tick()).toBe('skipped')
  clock.now += 180_000
  expect(await b.tick()).toBe('skipped')
  clock.now += 180_000
  return b.tick()
}

test('所有権: ロック失効後に別セッションが取得権を得たら、遅れた A の完了は B の結果を上書きしない', async () => {
  const { store, map } = makeStore()
  const clock = { now: 1_000_000 }
  const fakeA = makeFake({ reply: okReplies(answer(50)), holdReplies: true })
  const fakeB = makeFake({ reply: okReplies(answer(10)) })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  const tickA = a.tick()
  await flush()
  expect(stored(map).lockedAt).toBe(1_000_000)

  clock.now += 301_000
  expect(await tickThrice(b, clock)).toBe('fetched')
  const afterB = map.get(CACHE_KEY)!
  expect((afterB.value as Cache).lastSuccess?.fiveHour?.usedPercent).toBe(10)

  fakeA.releaseReplies()
  expect(await tickA).toBe('skipped')
  expect(map.get(CACHE_KEY)!.version).toBe(afterB.version)
  expect(fakeA.closed.length).toBe(1)
})

test('所有権: B が取得中（ロック保持）のとき、遅れた A の完了は B のロックを外さない', async () => {
  const { store, map } = makeStore()
  const clock = { now: 1_000_000 }
  const fakeA = makeFake({ reply: okReplies(answer(50)), holdReplies: true })
  const fakeB = makeFake({ reply: okReplies(answer(10)), holdReplies: true })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  const tickA = a.tick()
  await flush()
  clock.now += 301_000
  expect(await b.tick()).toBe('skipped')
  clock.now += 180_000
  expect(await b.tick()).toBe('skipped')
  clock.now += 180_000
  const tickB = b.tick()
  await flush()
  const lockedByB = map.get(CACHE_KEY)!
  expect(stored(map).lockedAt).toBe(1_661_000)

  fakeA.releaseReplies()
  expect(await tickA).toBe('skipped')
  expect(map.get(CACHE_KEY)!.version).toBe(lockedByB.version)
  expect(stored(map).lockedAt).toBe(1_661_000)

  fakeB.releaseReplies()
  expect(await tickB).toBe('fetched')
  expect(stored(map).lastSuccess?.fiveHour?.usedPercent).toBe(10)
  expect(stored(map).lockedAt).toBe(null)
})

test('壁時計だけが進んでも、A が応答を待っている間は B の最初の周期で起動しない', async () => {
  const { store } = makeStore()
  const clock = { now: 1_000_000 }
  const fakeA = makeFake({ reply: okReplies(result), holdReplies: true })
  const fakeB = makeFake({ reply: okReplies(result) })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  const tickA = a.tick()
  await flush()
  clock.now += 301_000 // 壁時計だけを 5 分以上進める
  expect(await b.tick()).toBe('skipped')
  expect(fakeB.opened.length).toBe(0)
  fakeA.releaseReplies()
  await tickA
})

test('B の観測が 3 周期に達する前に A が完了したら、B はロックを奪わず、A の結果を使う', async () => {
  const { store, map } = makeStore()
  const clock = { now: 1_000_000 }
  const fakeA = makeFake({ reply: okReplies(answer(50)), holdReplies: true })
  const fakeB = makeFake({ reply: okReplies(answer(10)) })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  const tickA = a.tick()
  await flush()
  clock.now += 301_000
  expect(await b.tick()).toBe('skipped') // 観測 1 回目
  fakeA.releaseReplies()
  expect(await tickA).toBe('fetched')
  expect(fakeB.opened.length).toBe(0)
  expect(stored(map).lockedAt).toBe(null)
  expect(stored(map).lastSuccess?.fiveHour?.usedPercent).toBe(50)
  expect((await b.read()).lastSuccess?.fiveHour?.usedPercent).toBe(50)
})

test('A が消失してロックが残り続けるとき、B は同じロックを 3 回観測し、5 分以上経てば回復して起動する', async () => {
  const { store } = makeStore({ v: 1, lastSuccess: null, lastAttempt: null, lockedAt: 1_000_000 })
  const clock = { now: 1_301_000 }
  const fakeB = makeFake({ reply: okReplies(result) })
  expect(await tickThrice(serviceFor(fakeB, store, clock), clock)).toBe('fetched')
  expect(fakeB.opened.length).toBe(1)
})

// ------------------------------------------------------------ 子プロセスの追跡とロック

const ENDED = new Error('agent-usage: process.close: takes a token this hooks module holds open (host check)')

test('終了済みの判定: 実測した拒否文言の完全一致（Mod 名の接頭辞と空白・大文字小文字の違いは許す）だけ', () => {
  expect(isEndedRejection(ENDED)).toBe(true)
  expect(isEndedRejection(new Error('probe3: process.close: takes a token this hooks module holds open (host check)'))).toBe(true)
  expect(isEndedRejection(new Error('x:  PROCESS.close: takes a token this hooks module holds open (host check) '))).toBe(true)
  for (const text of [
    'process.close: takes a token this hooks module holds open',
    'agent-usage: process.close: takes a token this hooks module holds open (host check) unknown',
    'unknown: agent-usage: process.close: takes a token this hooks module holds open (host check)',
    'agent-usage: process.read: takes a token this hooks module holds open (host check)',
    'agent-usage: process.close: takes a token this hooks module holds open (host check)!',
    'already closed',
    'unknown close failure',
    'process not found',
  ]) {
    expect(isEndedRejection(new Error(text))).toBe(false)
  }
})

test('追跡: 終了済みの拒否だけは追跡を外し、似た文言の失敗は外さない', async () => {
  const ended = makeFake({ reply: okReplies(result), closeFailures: -1, closeError: ENDED })
  const svcEnded = serviceFor(ended, makeStore().store, { now: 1_000_000 })
  await svcEnded.tick()
  const attempts = ended.closeAttempts.length
  await svcEnded.dispose()
  expect(ended.closeAttempts.length).toBe(attempts)

  for (const message of ['unknown close failure', 'already closed by something', 'agent-usage: process.close: takes a token this hooks module holds open']) {
    const fake = makeFake({ reply: okReplies(result), closeFailures: -1, closeError: new Error(message) })
    const svc = serviceFor(fake, makeStore().store, { now: 1_000_000 })
    await svc.tick()
    const before = fake.closeAttempts.length
    await svc.dispose()
    expect(fake.closeAttempts.length).toBe(before + MAX_CLOSE_ATTEMPTS)
    expect(fake.closed.length).toBe(0)
  }
})

test('close が失敗している間: 結果は保存するがロックは保持し、次の起動を抑止する。確認できたらロックを解除する', async () => {
  const fake = makeFake({ reply: okReplies(result), closeFailures: -1 })
  const { store, map } = makeStore()
  const clock = { now: 1_000_000 }
  const svc = serviceFor(fake, store, clock)

  expect(await svc.tick()).toBe('fetched')
  expect(stored(map).lastSuccess?.fiveHour?.usedPercent).toBe(22) // 結果は保存されている
  expect(stored(map).lockedAt).toBe(1_000_000) // ロックは保持
  expect(fake.closed.length).toBe(0)

  clock.now += 200_000 // 間隔は空いたが、close の再試行が失敗するので起動しない
  expect(await svc.tick()).toBe('skipped')
  expect(fake.opened.length).toBe(1)
  expect(stored(map).lockedAt).toBe(1_000_000)

  fake.setCloseFailures(0) // ホスト側が回復
  clock.now += 200_000 // 3 回目の周期: 再試行が成功してロックを解除し、取得できる
  expect(await svc.tick()).toBe('fetched')
  expect(fake.closed[0]).toBe(fake.opened[0])
  expect(fake.opened.length).toBe(2)
  expect(stored(map).lockedAt).toBe(null)
})

test('close 失敗中は、別セッションもロックで起動を抑止される（5 分まで）', async () => {
  const { store } = makeStore()
  const clock = { now: 1_000_000 }
  const fakeA = makeFake({ reply: okReplies(result), closeFailures: -1 })
  const fakeB = makeFake({ reply: okReplies(result) })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  expect(await a.tick()).toBe('fetched')
  clock.now += 200_000 // 試行の間隔は空いているが、A のロックが残っている
  expect(await b.tick()).toBe('skipped')
  expect(fakeB.opened.length).toBe(0)
  clock.now += 99_999 // ロック開始から 5 分未満
  expect(await b.tick()).toBe('skipped')
  clock.now += 1 // 5 分: ロック失効。ここから先はホストの close 結果に依存する限界
  expect(await b.tick()).toBe('fetched')
  expect(fakeB.opened.length).toBe(1)
})

test('open が保留中にタイムアウト: 次の周期では起動せず、open 完了後に閉じ、確認できたら起動できる', async () => {
  const fake = makeFake({ hang: true, gateOpen: true })
  const timers = makeTimers()
  const { store, map } = makeStore()
  const clock = { now: 1_000_000 }
  const svc = serviceFor(fake, store, clock, timers)

  const first = svc.tick()
  await flush()
  timers.fire() // open がまだ完了しないままタイムアウト
  expect(await first).toBe('fetched')
  expect(stored(map).lastAttempt?.error).toBe('timeout')
  expect(stored(map).lockedAt).toBe(1_000_000) // 起動要求が残っているのでロックは保持

  clock.now += 200_000
  expect(await svc.tick()).toBe('skipped') // 保留中の open があるので起動しない
  expect(fake.opened.length).toBe(0)

  fake.releaseOpen() // 遅れて open が完了する
  await flush()
  expect(fake.closed).toEqual([fake.opened[0]]) // 遅れて得たハンドルを閉じた
  clock.now += 200_000
  const third = svc.tick() // 追跡が空になったので、ロックも解除されて起動できる
  await flush()
  fake.releaseOpen()
  await flush()
  timers.fire()
  expect(await third).toBe('fetched')
  expect(fake.opened.length).toBe(2)
})

test('停止（dispose）と遅れて完了する open が競合しても、そのハンドルを閉じる', async () => {
  const fake = makeFake({ hang: true, gateOpen: true })
  const { store } = makeStore()
  const svc = serviceFor(fake, store, { now: 1_000_000 })

  const running = svc.tick()
  await flush()
  await svc.dispose()
  fake.releaseOpen()
  expect(await running).toBe('disposed')
  await flush()
  expect(fake.closed).toEqual([fake.opened[0]])
})

test('停止: ロック取得の書き込みを保留したまま dispose すると、子を起動せず、ロックも残さない', async () => {
  const { store: inner, map } = makeStore()
  let release: (() => void) | null = null
  let gateNext = true
  const store: StorePort = {
    get: (key, init) => inner.get(key, init),
    async set(key, value, init) {
      if (gateNext) {
        gateNext = false
        await new Promise<void>(resolve => (release = resolve))
      }
      return inner.set(key, value, init)
    },
  }
  const fake = makeFake({ reply: okReplies(result) })
  const svc = serviceFor(fake, store, { now: 1_000_000 })

  const running = svc.tick()
  await flush()
  await svc.dispose() // ロック取得の書き込みはまだ完了していない
  release!()
  expect(await running).toBe('disposed')
  await flush()
  expect(fake.opened.length).toBe(0)
  expect(fake.closeAttempts.length).toBe(0)
  expect(stored(map).lockedAt).toBe(null) // 取得した版のロックを解除した
})

// ------------------------------------------------------------ 失敗の理由区分（サービス経由で保存される）

test('失敗の理由区分は列挙値だけが保存され、生のエラー文言は保存されない', async () => {
  const secret = 'spawn EACCES C:/secret/path token=abc'
  const fake = makeFake({ openError: new Error(secret) })
  const { store, map } = makeStore()
  await serviceFor(fake, store, { now: 1_000_000 }).tick()
  expect(stored(map).lastAttempt).toEqual({ at: 1_000_000, error: 'failed', reason: 'launch-refused' })
  expect(JSON.stringify(stored(map))).not.toContain('secret')
})

// ------------------------------------------------------------ 時計の巻き戻り・停止後の試行時刻・遅延 open

test('時計の巻き戻り: A がロック取得後に時計が巻き戻っても、B は起動しない。巻き戻りが MAX_SKEW を超えたら回復する', async () => {
  const { store } = makeStore()
  const clock = { now: 10_000_000 }
  const fakeA = makeFake({ reply: okReplies(result), holdReplies: true })
  const fakeB = makeFake({ reply: okReplies(result) })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  const tickA = a.tick()
  await flush()
  clock.now -= 600_000 // 10 分巻き戻る（ロックは A の保持中）
  expect(await b.tick()).toBe('skipped')
  expect(fakeB.opened.length).toBe(0)

  fakeA.releaseReplies()
  await tickA // A の結果保存で、ロックは解除され、試行時刻は未来側に残る
  expect(fakeA.opened.length).toBe(1)
  expect(await b.tick()).toBe('skipped') // 試行時刻も直近として扱う
  expect(fakeB.opened.length).toBe(0)

  clock.now = 10_000_000 + 3_600_000 + 1_000 // 時計が追いつく
  expect(await b.tick()).toBe('fetched')
  expect(fakeA.opened.length + fakeB.opened.length).toBe(2)
})

test('巻き戻りが MAX_SKEW を超えても、保持者が生きている間（同じロックの観測が 3 周期未満）は B は起動しない', async () => {
  const { store } = makeStore()
  const clock = { now: 10_000_000 }
  const fakeA = makeFake({ reply: okReplies(result), holdReplies: true })
  const fakeB = makeFake({ reply: okReplies(result) })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  const tickA = a.tick()
  await flush()
  clock.now -= 2 * 3_600_000 // 2 時間巻き戻る（MAX_SKEW 超）
  expect(await b.tick()).toBe('skipped')
  clock.now += 180_000
  expect(await b.tick()).toBe('skipped') // 2 回目の観測（経過 180 秒）
  expect(fakeB.opened.length).toBe(0)

  fakeA.releaseReplies()
  await tickA
})

test('巻き戻りが MAX_SKEW を超え、保持者が消失したロックは、同じ値を 3 回（約 6 分）観測したら回復して取得できる', async () => {
  const { store } = makeStore({ v: 1, lastSuccess: null, lastAttempt: null, lockedAt: 10_000_000 })
  const fake = makeFake({ reply: okReplies(result) })
  const clock = { now: 10_000_000 - 2 * 3_600_000 }
  const svc = serviceFor(fake, store, clock)
  for (let i = 0; i < 2; i++) {
    expect(await svc.tick()).toBe('skipped')
    clock.now += 180_000
  }
  expect(fake.opened.length).toBe(0)
  expect(await svc.tick()).toBe('fetched')
  expect(fake.opened.length).toBe(1)
})

test('巻き戻りが MAX_SKEW を超えた試行時刻も、同じ値を 3 回観測したら回復する。観測の間にロックや値が変われば数え直す', async () => {
  const future = 10_000_000
  const { store, map } = makeStore({ v: 1, lastSuccess: null, lastAttempt: { at: future, error: null }, lockedAt: null })
  const fake = makeFake({ reply: okReplies(result) })
  const clock = { now: future - 2 * 3_600_000 }
  const svc = serviceFor(fake, store, clock)
  expect(await svc.tick()).toBe('skipped')
  clock.now += 180_000
  expect(await svc.tick()).toBe('skipped')
  // 別の値に変わったら数え直す
  map.set(CACHE_KEY, { value: { v: 1, lastSuccess: null, lastAttempt: { at: future + 1, error: null }, lockedAt: null }, version: 99 })
  clock.now += 180_000
  expect(await svc.tick()).toBe('skipped')
  clock.now += 180_000
  expect(await svc.tick()).toBe('skipped')
  clock.now += 180_000
  expect(await svc.tick()).toBe('fetched')
})

test('停止後の試行時刻: 起動後（open 完了後）に dispose して close に成功すれば、別セッションは 175 秒未満では起動しない', async () => {
  const { store, map } = makeStore()
  const clock = { now: 1_000_000 }
  const fakeA = makeFake({ hang: true })
  const fakeB = makeFake({ reply: okReplies(result) })
  const a = serviceFor(fakeA, store, clock)
  const b = serviceFor(fakeB, store, clock)

  const running = a.tick()
  await flush()
  expect(fakeA.opened.length).toBe(1)
  await a.dispose() // 結果保存の前に停止
  await running
  expect(fakeA.closed.length).toBeGreaterThanOrEqual(1)
  expect(stored(map).lockedAt).toBe(null)
  expect(stored(map).lastAttempt?.at).toBe(1_000_000) // 起動した試行の時刻が残る

  clock.now += 174_999
  expect(await b.tick()).toBe('skipped')
  expect(fakeB.opened.length).toBe(0)
  clock.now += 1
  expect(await b.tick()).toBe('fetched')
})

test('停止後の試行時刻: 起動前に停止した場合は、試行時刻を更新しない', async () => {
  const prior: Cache = { ...EMPTY_CACHE, lastAttempt: { at: 100, error: 'failed', reason: 'protocol' } }
  const { store: inner, map } = makeStore(prior)
  let release: (() => void) | null = null
  const store: StorePort = {
    get: (key, init) => inner.get(key, init),
    async set(key, value, init) {
      if (release === null) await new Promise<void>(resolve => (release = resolve))
      return inner.set(key, value, init)
    },
  }
  const fake = makeFake({ reply: okReplies(result) })
  const svc = serviceFor(fake, store, { now: 1_000_000 })
  const running = svc.tick()
  await flush()
  await svc.dispose()
  release!()
  expect(await running).toBe('disposed')
  await flush()
  expect(fake.opened.length).toBe(0)
  expect(stored(map).lastAttempt).toEqual({ at: 100, error: 'failed', reason: 'protocol' })
  expect(stored(map).lockedAt).toBe(null)
})

test('遅延 open: タイムアウトの返却 → dispose → open 完了 → close 成功の順で、追加の tick なしにロックが解除される', async () => {
  const fake = makeFake({ hang: true, gateOpen: true })
  const timers = makeTimers()
  const { store, map } = makeStore()
  const svc = serviceFor(fake, store, { now: 1_000_000 }, timers)

  const first = svc.tick()
  await flush()
  timers.fire()
  expect(await first).toBe('fetched')
  expect(stored(map).lockedAt).toBe(1_000_000) // 保留中の open があるのでロックは保持

  await svc.dispose()
  expect(stored(map).lockedAt).toBe(1_000_000)
  fake.releaseOpen()
  await flush()
  expect(fake.closed).toEqual([fake.opened[0]])
  expect(stored(map).lockedAt).toBe(null)
  expect(stored(map).lastAttempt?.error).toBe('timeout') // 結果も残っている
})

test('遅延 open の拒否: タイムアウトの返却 → dispose → 保留の open が reject されても、追加の tick なしにロックが解除される', async () => {
  let rejectOpen: ((error: Error) => void) | null = null
  const fake = makeFake({ hang: true })
  fake.port.open = () => new Promise((_, reject) => (rejectOpen = reject))
  const timers = makeTimers()
  const { store, map } = makeStore()
  const svc = serviceFor(fake, store, { now: 1_000_000 }, timers)

  const first = svc.tick()
  await flush()
  timers.fire()
  expect(await first).toBe('fetched')
  expect(stored(map).lockedAt).toBe(1_000_000) // 保留中の open があるのでロックは保持

  await svc.dispose()
  expect(stored(map).lockedAt).toBe(1_000_000)
  rejectOpen!(new Error('spawn failed'))
  await flush()
  expect(stored(map).lockedAt).toBe(null)
  expect(stored(map).lastAttempt?.error).toBe('timeout')
})

// ------------------------------------------------------------ 遅延 close・解除の再試行・切断中の後処理

test('遅延 close: タイムアウト保存後に open が遅れて成功し、close を確認したら、追加の tick なしにロックが解除される', async () => {
  const fake = makeFake({ hang: true, gateOpen: true })
  const timers = makeTimers()
  const { store, map } = makeStore()
  const svc = serviceFor(fake, store, { now: 1_000_000 }, timers)

  const first = svc.tick()
  await flush()
  timers.fire()
  expect(await first).toBe('fetched')
  expect(stored(map).lockedAt).toBe(1_000_000)

  fake.releaseOpen() // 停止していない状態で、遅れて open が成功する
  await flush()
  expect(fake.closed).toEqual([fake.opened[0]])
  expect(stored(map).lockedAt).toBe(null)
  expect(stored(map).lastAttempt?.error).toBe('timeout')
})

/** 解除の書き込みを制御できるストア。 */
function makeFlakyStore() {
  const base = makeStore()
  const control = { rejectSets: 0, setCalls: 0 }
  const store: StorePort = {
    get: (key, init) => base.store.get(key, init),
    async set(key, value, init) {
      control.setCalls += 1
      if (control.rejectSets > 0) {
        control.rejectSets -= 1
        const current = await base.store.get(key, { isVersioned: true })
        return { isSet: false, version: current.version }
      }
      return base.store.set(key, value, init)
    },
  }
  return { ...base, store, control }
}

test('解除の再試行: 解除の書き込みが一時的に拒否されても、所有版を保持して次の周期に再試行し、解除される', async () => {
  const { store, map, control } = makeFlakyStore()
  const fake = makeFake({ reply: okReplies(result), closeFailures: -1 })
  const svc = serviceFor(fake, store, { now: 1_000_000 })

  expect(await svc.tick()).toBe('fetched')
  expect(stored(map).lockedAt).toBe(1_000_000)

  fake.setCloseFailures(0)
  control.rejectSets = 1 // 解除の書き込みが 1 回拒否される
  await svc.cleanup()
  expect(fake.closed.length).toBeGreaterThanOrEqual(1)
  expect(stored(map).lockedAt).toBe(1_000_000) // まだ残っている

  await svc.cleanup() // 次の周期: 所有版を保持していたので再試行できる
  expect(stored(map).lockedAt).toBe(null)
  expect(fake.opened.length).toBe(1) // 新しい codex は起動していない
})

test('解除の再試行: 版が一致しない（他セッションが取得済み）なら、書かずに所有権を手放す', async () => {
  const { store, map, control } = makeFlakyStore()
  const fake = makeFake({ reply: okReplies(result), closeFailures: -1 })
  const svc = serviceFor(fake, store, { now: 1_000_000 })
  expect(await svc.tick()).toBe('fetched')

  const other = { ...stored(map), lockedAt: 1_100_000 } // 他セッションが取得した状態
  map.set(CACHE_KEY, { value: other, version: map.get(CACHE_KEY)!.version + 1 })
  fake.setCloseFailures(0)
  const before = control.setCalls
  control.rejectSets = 1_000
  await svc.cleanup()
  const afterFirst = control.setCalls
  expect(afterFirst).toBe(before + 1) // 1 回だけ試み、拒否された
  await svc.cleanup()
  await svc.cleanup()
  expect(control.setCalls).toBe(afterFirst) // 所有権を手放したので、以後は書き込まない
  expect(stored(map).lockedAt).toBe(1_100_000) // 他セッションのロックは触っていない
})

test('後処理のみ: close が回復したら、新しい codex を起動せずに子とロックを片付ける', async () => {
  const fake = makeFake({ reply: okReplies(result), closeFailures: -1 })
  const { store, map } = makeStore()
  const svc = serviceFor(fake, store, { now: 1_000_000 })
  expect(await svc.tick()).toBe('fetched')
  expect(fake.closed.length).toBe(0)

  await svc.cleanup() // まだ失敗している
  expect(stored(map).lockedAt).toBe(1_000_000)
  fake.setCloseFailures(0)
  await svc.cleanup()
  expect(fake.closed.length).toBe(1)
  expect(stored(map).lockedAt).toBe(null)
  expect(fake.opened.length).toBe(1)
})
