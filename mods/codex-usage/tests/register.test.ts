import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

// register.tsx の配線を、時計・プロセス・ストアを差し替えて確かめる（実 codex は呼ばない）。

const START = new Date(2026, 11, 9, 12, 0, 0).getTime()
const RESET = Math.floor(START / 1000) + 3600

const result = {
  rateLimits: {
    primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: RESET },
    secondary: { usedPercent: 76, windowDurationMins: 10080, resetsAt: RESET + 86400 },
    accountId: 'acct-secret-id',
  },
}

type Env = { surfaces: string[]; sysname: string }

const BAND = {
  plugin: 'codex-usage',
  component: 'AbovePrompt',
  requestId: 'codex-usage',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

type Seen = { opened: number; closed: number; sent: string[]; commands: string[]; configSets: unknown[]; invalidations: number; closeFailures: number }

function setup(on: On, env: Env, entries?: Record<string, unknown>): Seen {
  const seen: Seen = { opened: 0, closed: 0, sent: [], commands: [], configSets: [], invalidations: 0, closeFailures: 0 }
  const queue: Array<{ stream: 'stdout'; text: string }> = []

  mock.store(on, entries)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.surfaces', () => ({ value: [...env.surfaces] as never }))
  on('session.machine', () => ({
    value: { sysname: env.sysname, release: '10.0', machine: 'x86_64', packageManagers: [], runtimes: [] } as never,
  }))
  on('command.register', (_, e) => {
    seen.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('process.open', () => {
    seen.opened += 1
    return { value: {} }
  })
  on('process.send', (_, e) => {
    for (const line of e.text.split('\n')) {
      if (line.trim() === '') continue
      seen.sent.push(line)
      const message = JSON.parse(line) as { id?: number }
      if (message.id === 1) queue.push({ stream: 'stdout', text: `${JSON.stringify({ id: 1, result: {} })}\n` })
      if (message.id === 2) queue.push({ stream: 'stdout', text: `${JSON.stringify({ id: 2, result })}\n` })
    }
    return { value: undefined }
  })
  on('process.read', () => ({ value: queue.shift() ?? { exit: { code: 0, signal: null } } }))
  on('process.close', () => {
    if (seen.closeFailures > 0) throw new Error('close failed: permission denied')
    seen.closed += 1
    return { value: undefined }
  })
  on('ui.invalidate', () => {
    seen.invalidations += 1
    return { value: undefined }
  })
  on('config.set', (_, e) => {
    seen.configSets.push({ key: e.key, value: e.value })
    return { value: e.value }
  })
  return seen
}

const RUN = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

const START_INPUT = { cwd: '/', surface: 'desktop', isInteractive: true } as const

test('有効 + Desktop: 開始 1 秒後に 1 回取得し、180 秒ごとに再取得して、毎回プロセスを閉じる', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const seen = setup(on, { surfaces: ['desktop'], sysname: 'Windows_NT' })

  await $.session.start(START_INPUT)
  expect(seen.opened).toBe(0) // セッション開始を待たせない
  await clock.advance(1_000)
  expect(seen.opened).toBe(1)
  expect(seen.closed).toBe(1)
  expect(seen.sent.map(line => (JSON.parse(line) as { method: string }).method)).toEqual([
    'initialize',
    'initialized',
    'account/rateLimits/read',
  ])

  await clock.advance(179_000) // 開始から 181 秒の周期
  expect(seen.opened).toBe(2)
  expect(seen.closed).toBe(2)
})

test('別セッションが直前に取得済み（共有ストア）なら、最初の実行では codex を起動しない', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const shared = {
    v: 1,
    lastSuccess: { fiveHour: { usedPercent: 3, resetsAt: RESET }, weekly: null, fetchedAt: START - 10_000 },
    lastAttempt: { at: START - 10_000, error: null },
    lockedAt: null,
  }
  const seen = setup(on, { surfaces: ['desktop'], sysname: 'Windows_NT' }, { 'cache-v1': shared })

  await $.session.start(START_INPUT)
  await clock.advance(1_000)
  expect(seen.opened).toBe(0)
  await clock.advance(179_000) // 最初の定期実行（180 秒後）は、直近の試行から 150 秒を超えているので取得する
  expect(seen.opened).toBe(1)
})

test('無効（enabled: false）: 取得も子プロセスも起動しないが、コマンドは登録する', { options: { enabled: false } }, async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const seen = setup(on, { surfaces: ['desktop'], sysname: 'Windows_NT' })

  await $.session.start(START_INPUT)
  await clock.advance(400_000)
  expect(seen.opened).toBe(0)
  expect(seen.commands).toContain('codex-usage')
})

test('Desktop が接続していなければ取得しない', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const seen = setup(on, { surfaces: ['terminal'], sysname: 'Windows_NT' })

  await $.session.start({ ...START_INPUT, surface: 'terminal' })
  await clock.advance(400_000)
  expect(seen.opened).toBe(0)
})

test('Windows 以外では取得しない', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const seen = setup(on, { surfaces: ['desktop'], sysname: 'Darwin' })

  await $.session.start(START_INPUT)
  await clock.advance(400_000)
  expect(seen.opened).toBe(0)
})

test('Desktop の切断中は取得せず、再接続で再開する（接続は都度判定）', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const env: Env = { surfaces: ['desktop'], sysname: 'Windows_NT' }
  const seen = setup(on, env)

  await $.session.start(START_INPUT)
  await clock.advance(1_000)
  expect(seen.opened).toBe(1)

  env.surfaces = [] // 切断
  await clock.advance(400_000)
  expect(seen.opened).toBe(1)

  env.surfaces = ['desktop'] // 再接続
  await clock.advance(180_000)
  expect(seen.opened).toBe(2)
})

test('close が失敗したまま Desktop が切断しても、次の周期で子を閉じ、ロックを解除する（新規起動はしない）', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const env: Env = { surfaces: ['desktop'], sysname: 'Windows_NT' }
  const seen = setup(on, env)
  seen.closeFailures = 1_000

  await $.session.start(START_INPUT)
  await clock.advance(1_000)
  expect(seen.opened).toBe(1)
  expect(seen.closed).toBe(0) // close が失敗している

  env.surfaces = [] // 切断
  seen.closeFailures = 0 // close が回復
  await clock.advance(180_000)
  expect(seen.closed).toBe(1) // 切断中の周期でも片付く
  expect(seen.opened).toBe(1) // 新しい codex は起動しない

  env.surfaces = ['desktop'] // 再接続
  await clock.advance(180_000)
  expect(seen.opened).toBe(2) // ロックが解除されているので、次の周期で取得できる
})

test('/clear（session.end の reason: clear）では取得が続く', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const seen = setup(on, { surfaces: ['desktop'], sysname: 'Windows_NT' })

  await $.session.start(START_INPUT)
  await clock.advance(1_000)
  expect(seen.opened).toBe(1)

  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
  await clock.advance(180_000)
  expect(seen.opened).toBe(2)
  await clock.advance(180_000)
  expect(seen.opened).toBe(3)
})

for (const reason of ['unload', 'prompt_input_exit', 'other', 'resume'] as const) {
  test(`session.end（${reason}）では定期取得と子プロセスの起動が止まる`, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const seen = setup(on, { surfaces: ['desktop'], sysname: 'Windows_NT' })
    await $.session.start(START_INPUT)
    await clock.advance(1_000)
    expect(seen.opened).toBe(1)

    await $.session.end({ reason, sessionId: 's', resume: { id: 's' } })
    await clock.advance(1_000_000)
    expect(seen.opened).toBe(1)
  })
}

test('/codex-usage off / on は設定 enabled を書き換える', async ($, on) => {
  mock.clock(on, { now: START })
  const seen = setup(on, { surfaces: ['desktop'], sysname: 'Windows_NT' })
  await $.session.start(START_INPUT)

  const off = await $.command.run({ ...RUN, command: 'codex-usage', args: 'off' })
  expect(off.text).toContain('無効')
  const onResult = await $.command.run({ ...RUN, command: 'codex-usage', args: ' ON ' })
  expect(onResult.text).toContain('有効')
  expect(seen.configSets).toEqual([
    { key: 'codex-usage.enabled', value: false },
    { key: 'codex-usage.enabled', value: true },
  ])

  const help = await $.command.run({ ...RUN, command: 'codex-usage', args: 'bogus' })
  expect(help.text).toContain('使い方')
  expect(seen.configSets.length).toBe(2)
})

test('180 秒の周期の末尾でも、取得の有無（取得・Desktop 切断）にかかわらず再描画を要求する', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const env: Env = { surfaces: ['desktop'], sysname: 'Windows_NT' }
  const seen = setup(on, env)

  await $.session.start(START_INPUT)
  await clock.advance(1_000) // 取得した周期（30 秒周期はまだ来ていない）
  expect(seen.invalidations).toBe(1)
  expect(seen.opened).toBe(1)
  env.surfaces = [] // Desktop 切断: 取得しない周期
  const before = seen.invalidations
  await clock.advance(180_000)
  expect(seen.invalidations).toBeGreaterThan(before)
  expect(seen.opened).toBe(1)
})

const FIXED = (fetchedAtOffset: number, resetsInSec: number) => ({
  v: 1,
  lastSuccess: {
    fiveHour: { usedPercent: 22, resetsAt: Math.floor(START / 1000) + resetsInSec },
    weekly: { usedPercent: 76, resetsAt: Math.floor(START / 1000) + 3 * 86400 },
    fetchedAt: START + fetchedAtOffset,
  },
  lastAttempt: { at: START + fetchedAtOffset, error: null },
  lockedAt: null,
})

test('30 秒周期の再描画で、期限（最終成功から 9 分）直後の描画が --% と「期限切れ」になる（取得は増えない）', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const env: Env = { surfaces: ['desktop'], sysname: 'Windows_NT' }
  const seen = setup(on, env, { 'cache-v1': FIXED(-1_000, 5 * 3600) })

  await $.session.start(START_INPUT)
  await clock.advance(1_000) // 共有キャッシュが新しいので取得しない
  env.surfaces = [] // 以降は取得させない
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^22%$/ }))?.text).toBe('22%')
  await ui.unmount()

  await clock.advance(9 * 60_000 - 31_000) // 期限（START-1s+9 分）の約 30 秒前まで
  const before = seen.invalidations
  await clock.advance(61_000) // 期限を跨ぐ。この間に 30 秒周期が少なくとも 2 回ある
  expect(seen.invalidations - before).toBeGreaterThanOrEqual(2)

  const redrawn = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await redrawn.find({ type: 'Text', text: /^22%$/ })).toBeUndefined()
  expect((await redrawn.find({ type: 'Text', text: /^--%$/ }))?.text).toBe('--%')
  expect((await redrawn.find({ type: 'Text', text: '[期限切れ]' }))?.text).toBe('[期限切れ]')
  expect(seen.opened).toBe(0)
  await redrawn.unmount()
})

test('30 秒周期の再描画で、枠のリセット時刻の直後の描画が期限切れになる（取得は増えない）', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const env: Env = { surfaces: ['desktop'], sysname: 'Windows_NT' }
  const seen = setup(on, env, { 'cache-v1': FIXED(-1_000, 120) }) // 5h 枠が 2 分後にリセット
  await $.session.start(START_INPUT)
  await clock.advance(1_000)
  env.surfaces = []

  await clock.advance(100_000) // リセット（START+120 秒）の 20 秒前
  const early = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await early.find({ type: 'Text', text: /^22%$/ }))?.text).toBe('22%')
  await early.unmount()
  const before = seen.invalidations
  await clock.advance(30_000) // リセットを跨ぐ。30 秒周期が 1 回以上ある
  expect(seen.invalidations).toBeGreaterThan(before)

  const redrawn = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await redrawn.find({ type: 'Text', text: /^22%$/ })).toBeUndefined()
  expect((await redrawn.find({ type: 'Text', text: '[期限切れ]' }))?.text).toBe('[期限切れ]')
  expect(seen.opened).toBe(0)
})

test('描画まで通して、実時刻が取得時刻より前なら、取得値は通常色にならない', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const env: Env = { surfaces: ['desktop'], sysname: 'Windows_NT' }
  const future = START + 600_000 // 10 分後に取得したことになっている（時計の巻き戻り）
  setup(on, env, { 'cache-v1': FIXED(600_000, 5 * 3600) })
  await $.session.start(START_INPUT)
  await clock.advance(1_000)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(future).toBeGreaterThan(START)
  expect(await ui.find({ type: 'Text', text: /^22%$/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^--%$/ }))?.text).toBe('--%')
  await ui.unmount()
})

test('終了（unload）で 180 秒周期も 30 秒周期も止まり、再描画も要求されなくなる', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const env: Env = { surfaces: ['desktop'], sysname: 'Windows_NT' }
  const cache = {
    v: 1,
    lastSuccess: {
      fiveHour: { usedPercent: 22, resetsAt: Math.floor(START / 1000) + 5 * 3600 },
      weekly: null,
      fetchedAt: START - 1_000,
    },
    lastAttempt: { at: START - 1_000, error: null },
    lockedAt: null,
  }
  const seen = setup(on, env, { 'cache-v1': cache })
  await $.session.start(START_INPUT)
  await clock.advance(1_000)

  await $.session.end({ reason: 'unload', sessionId: 's', resume: { id: 's' } })
  const before = seen.invalidations
  await clock.advance(10 * 3600_000)
  expect(seen.invalidations).toBe(before)
})
