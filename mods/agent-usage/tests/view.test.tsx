import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { ringSvg } from '../hooks/lib/view'
import type { Cache } from '../hooks/lib/usage'

const BAND = {
  plugin: 'agent-usage',
  component: 'AbovePrompt',
  requestId: 'agent-usage',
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

const WINDOWS = { sysname: 'Windows_NT', release: '10.0.26300', machine: 'x86_64', packageManagers: [], runtimes: [] } as never
const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime()

// resetsAt は十分先、取得時刻は直前にして、期限切れにならない値を作る。
function cacheFor(five: number, week: number): Cache {
  const now = NOW
  return {
    v: 1,
    lastSuccess: {
      fiveHour: { usedPercent: five, resetsAt: Math.floor(now / 1000) + 3 * 3600 },
      weekly: { usedPercent: week, resetsAt: Math.floor(now / 1000) + 3 * 86400 },
      fetchedAt: now - 1000,
    },
    lastAttempt: { at: now - 1000, error: null },
    lockedAt: null,
  }
}

/** 描画された Svg の source をすべて返す。 */
async function svgSources(ui: { findAll: (q: { type: string }) => Promise<unknown[]> }): Promise<string[]> {
  const all = (await ui.findAll({ type: 'Svg' })) as Array<{ props?: { source?: string } }>
  return all.map(svg => svg.props?.source ?? '')
}

test('Desktop: 1 行にリングと Codex / 5h / 7d / 使用済み% を出し、詳細はリングのツールチップに持つ', { options: { showClaude: false } }, async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.machine', () => ({ value: WINDOWS }))
  const cache = cacheFor(22, 76)
  on('state.get', () => ({ value: { value: { shape: 'cache-1', value: cache }, version: 1 } }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: 'Codex' }))?.text).toBe('Codex')
  expect((await ui.find({ type: 'Text', text: /^5h$/ }))?.text).toBe('5h')
  expect((await ui.find({ type: 'Text', text: /^7d$/ }))?.text).toBe('7d')
  expect((await ui.find({ type: 'Text', text: /^22%$/ }))?.text).toBe('22%')
  expect((await ui.find({ type: 'Text', text: /^76%$/ }))?.text).toBe('76%')

  const sources = await svgSources(ui)
  expect(sources.length).toBe(2)
  expect(sources[0]).toContain('<title>5時間使用量')
  expect(sources[0]).toContain('使用済み：22% ／ 残り：78%')
  expect(sources[0]).toContain('リセット：12/09 15:00')
  expect(sources[1]).toContain('<title>週間使用量')
  expect(sources[1]).toContain('リセット：12/12 12:00')
  // 詳細は帯の中の行としては描かない（リングを離れて詳細へ移っても開いたままになる構成を避ける）。
  expect(await ui.find({ type: 'Text', text: /リセット：/ })).toBeUndefined()
  await ui.unmount()
})

test('Desktop: 取得失敗の種別ラベルを出す', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.machine', () => ({ value: WINDOWS }))
  const cache: Cache = { v: 1, lastSuccess: null, lastAttempt: { at: NOW, error: 'not-logged-in' }, lockedAt: null }
  // register.tsx の atom が保存する形（shape タグつき）で状態を返す。
  on('state.get', () => ({ value: { value: { shape: 'cache-1', value: cache }, version: 1 } }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: '[未ログイン]' }))?.text).toBe('[未ログイン]')
  expect((await svgSources(ui)).join('')).toContain('codex login')
  await ui.unmount()
})

test('Desktop: 失敗と期限切れが重なると 2 つのラベルを並べ、通常行は --%', async ($, on) => {
  mock.clock(on, { now: NOW })
  const cache = cacheFor(22, 76)
  cache.lastSuccess!.fetchedAt = NOW - 10 * 60_000
  cache.lastAttempt = { at: NOW, error: 'failed' }
  on('state.get', () => ({ value: { value: { shape: 'cache-1', value: cache }, version: 1 } }))
  on('session.machine', () => ({ value: WINDOWS }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: '[取得失敗]' }))?.text).toBe('[取得失敗]')
  expect((await ui.find({ type: 'Text', text: '[期限切れ]' }))?.text).toBe('[期限切れ]')
  expect(await ui.find({ type: 'Text', text: /^22%$/ })).toBeUndefined()
  expect((await svgSources(ui)).join('')).toContain('参考（最新値ではありません）：使用済み 22%')
  await ui.unmount()
})

test('Desktop: 片枠だけ取れたとき、取れた枠だけ描き、欠落枠のリングは存在しない', { options: { showClaude: false } }, async ($, on) => {
  mock.clock(on, { now: NOW })
  const cache = cacheFor(22, 76)
  cache.lastSuccess!.weekly = null
  on('state.get', () => ({ value: { value: { shape: 'cache-1', value: cache }, version: 1 } }))
  on('session.machine', () => ({ value: WINDOWS }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /^22%$/ }))?.text).toBe('22%')
  expect(await ui.find({ type: 'Text', text: /^7d$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^--%$/ })).toBeUndefined()
  const sources = await svgSources(ui)
  // リングは 5h の 1 つと、状態ラベルの「i」アイコン。7d のリングはない。
  expect(sources.filter(s => s.includes('使用済み')).length).toBe(1) // 5h のリングだけ
  expect((await ui.find({ type: 'Text', text: '[一部未取得]' }))?.text).toBe('[一部未取得]')
  await ui.unmount()
})

test('Windows 以外では Desktop でも何も描かない', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.machine', () => ({ value: { ...(WINDOWS as object), sysname: 'Darwin' } as never }))
  on('ui.render', () => ({ type: 'engine', ref: 0 }) as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'Codex' })).toBeUndefined()
  await ui.unmount()
})

test('terminal など Desktop 以外では何も描かず、壊れない', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.machine', () => ({ value: WINDOWS }))
  const cache = cacheFor(22, 76)
  // register.tsx の atom が保存する形（shape タグつき）で状態を返す。
  on('state.get', () => ({ value: { value: { shape: 'cache-1', value: cache }, version: 1 } }))
  on('ui.render', () => ({ type: 'engine', ref: 0 }) as never)

  for (const surface of ['terminal', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: 'Codex' })).toBeUndefined()
    await ui.unmount()
  }
})

test('リングの描画: 0% は弧なし、100% は全周、色は境界で切り替わる', () => {
  const empty = ringSvg(0, 'normal')
  expect(empty).toContain('stroke-dasharray="0.00 ')

  const full = ringSvg(100, 'danger')
  const circumference = (2 * Math.PI * 6).toFixed(2)
  expect(full).toContain(`stroke-dasharray="${circumference} ${circumference}"`)

  expect(ringSvg(74, 'normal')).toContain('#3fb950')
  expect(ringSvg(75, 'warn')).toContain('#f0883e')
  expect(ringSvg(90, 'danger')).toContain('#f85149')

  // 割合なしは弧を描かない（0% と区別する）。
  const unknown = ringSvg(null, null)
  expect(unknown).toContain('stroke-dasharray="2 2.4"')
  expect(unknown.match(/<circle/g)?.length).toBe(1)
})

// ---------------------------------------------------------------- Claude の併記・1 行・残り時間

type Limit = { kind: string; percentUsed: number; resetsAt?: string }

const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()
const HOUR = 3_600_000

/** session.usage を差し替える。配列なら rateLimits として返し、Error なら呼び出しを失敗させる。 */
function mockUsage(on: On, limits: Limit[] | Error) {
  on('session.usage', () => {
    if (limits instanceof Error) throw limits
    return { value: { startedAt: NOW, context: {}, rateLimits: limits } as never }
  })
}

function codexOk(on: On, cache: Cache = cacheFor(32, 78)) {
  on('session.machine', () => ({ value: WINDOWS }))
  on('state.get', () => ({ value: { value: { shape: 'cache-1', value: cache }, version: 1 } }))
}

const CLAUDE_OK: Limit[] = [
  { kind: 'five_hour', percentUsed: 18, resetsAt: iso(2 * HOUR) },
  { kind: 'seven_day', percentUsed: 41.4, resetsAt: iso(23 * HOUR + 30 * 60_000) },
]

async function texts(ui: { findAll: (q: { type: string }) => Promise<unknown[]> }): Promise<string[]> {
  const all = (await ui.findAll({ type: 'Text' })) as Array<{ text?: string }>
  return all.map(t => t.text ?? '')
}

test('Desktop: Codex と Claude を 1 行で並べ、| は dimColor、7d の横に残り時間を出す', async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  mockUsage(on, CLAUDE_OK)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  // 表示順: Codex ... | Claude ...
  expect(await texts(ui)).toEqual([
    'Codex', '5h', '32%', '7d', '78%', 'あと3日',
    '|',
    'Claude', '5h', '18%', '7d', '41%', 'あと23時間',
  ])
  const bar = (await ui.findAll({ type: 'Text' })).find(t => (t as { text?: string }).text === '|') as { props?: Record<string, unknown> }
  expect(bar.props?.dimColor).toBe(true)
  const remaining = (await ui.find({ type: 'Text', text: 'あと3日' })) as { props?: Record<string, unknown> }
  expect(remaining.props?.dimColor).toBe(true)

  // 1 行: すべての Box が row、折り返し指定は nowrap、Text は折り返さない。
  const boxes = (await ui.findAll({ type: 'Box' })) as Array<{ props?: Record<string, unknown> }>
  expect(boxes.length).toBeGreaterThan(0)
  for (const box of boxes) {
    expect(box.props?.flexDirection).toBe('row')
    expect(box.props?.flexWrap).toBe('nowrap')
  }
  for (const t of (await ui.findAll({ type: 'Text' })) as Array<{ props?: Record<string, unknown> }>) {
    expect(t.props?.wrap).toBe('truncate-end')
  }
  await ui.unmount()
})

test('Desktop: 残り時間は 7d の ok だけ。5h・期限切れ・失敗・未取得・resetsAt なしには出ない', async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  mockUsage(on, [
    { kind: 'five_hour', percentUsed: 5, resetsAt: iso(2 * HOUR) },
    { kind: 'seven_day', percentUsed: 6 }, // resetsAt なし
  ])
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const list = await texts(ui)
  // Codex の 7d だけが残り時間を持つ。Claude の 5h にも、resetsAt なしの 7d にも出ない。
  expect(list.filter(t => t.startsWith('あと'))).toEqual(['あと3日'])
  await ui.unmount()
})

test('Desktop: Codex が失敗なら Codex 側に残り時間は出ない（Claude は出る）', async ($, on) => {
  mock.clock(on, { now: NOW })
  const failed: Cache = { v: 1, lastSuccess: null, lastAttempt: { at: NOW, error: 'timeout' }, lockedAt: null }
  codexOk(on, failed)
  mockUsage(on, CLAUDE_OK)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const list = await texts(ui)
  expect(list.slice(0, list.indexOf('|')).filter(t => t.startsWith('あと'))).toEqual([])
  expect(list.filter(t => t.startsWith('あと'))).toEqual(['あと23時間'])
  await ui.unmount()
})

test('Desktop: Claude の 7d が期限切れなら --% と [期限切れ]、残り時間は出さず、5h は出る', async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  mockUsage(on, [
    { kind: 'five_hour', percentUsed: 10, resetsAt: iso(HOUR) },
    { kind: 'seven_day', percentUsed: 90, resetsAt: iso(0) }, // ちょうど今リセット
  ])
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const list = await texts(ui)
  expect(list).toContain('[期限切れ]')
  expect(list).toContain('10%')
  expect(list).not.toContain('90%')
  expect(list.filter(t => t.startsWith('あと'))).toEqual(['あと3日']) // Codex のみ
  await ui.unmount()
})

test('Desktop: Claude の取得に失敗しても Codex は表示され、Claude は --% と [未取得]（warning）で隠さない', async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  mockUsage(on, new Error('boom'))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const list = await texts(ui)
  expect(list).toEqual(['Codex', '5h', '32%', '7d', '78%', 'あと3日', '|', 'Claude', '5h', '--%', '7d', '--%', '[未取得]'])
  const label = (await ui.find({ type: 'Text', text: '[未取得]' })) as { props?: Record<string, unknown> }
  expect(label.props?.color).toBe('warning')
  expect((await svgSources(ui)).join('')).toContain('Claude の使用量を取得できませんでした')
  await ui.unmount()
})

test('Desktop: rateLimits が空（最初の API 応答前・非サブスクリプション）は [未取得] で、理由をホバーに出す', async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  mockUsage(on, [])
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await texts(ui)).slice(-5)).toEqual(['5h', '--%', '7d', '--%', '[未取得]'])
  const joined = (await svgSources(ui)).join('')
  expect(joined).toContain('最初の API 応答の前')
  expect(joined).toContain('サブスクリプション以外')
  await ui.unmount()
})

test('Desktop: Claude が片枠だけなら取れた枠だけ描き [一部未取得]。0% とは区別する', async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  mockUsage(on, [{ kind: 'seven_day', percentUsed: 0, resetsAt: iso(50 * HOUR) }])
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const list = await texts(ui)
  expect(list.slice(list.indexOf('Claude'))).toEqual(['Claude', '7d', '0%', 'あと2日', '[一部未取得]'])
  await ui.unmount()
})

test('Desktop: Codex が失敗していても Claude は通常どおり表示される', async ($, on) => {
  mock.clock(on, { now: NOW })
  const failed: Cache = { v: 1, lastSuccess: null, lastAttempt: { at: NOW, error: 'cli-missing' }, lockedAt: null }
  codexOk(on, failed)
  mockUsage(on, CLAUDE_OK)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const list = await texts(ui)
  expect(list).toContain('[CLI未導入]')
  expect(list.slice(list.indexOf('Claude'))).toEqual(['Claude', '5h', '18%', '7d', '41%', 'あと23時間'])
  await ui.unmount()
})

test('Desktop: showClaude=false なら Claude も | も出さず、session.usage も呼ばない', { options: { showClaude: false } }, async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  let called = 0
  on('session.usage', () => {
    called += 1
    return { value: { startedAt: NOW, context: {}, rateLimits: CLAUDE_OK } as never }
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await texts(ui)).toEqual(['Codex', '5h', '32%', '7d', '78%', 'あと3日'])
  expect(called).toBe(0)
  await ui.unmount()
})

test('Desktop: Claude のホバー詳細は 使用済み／残り／リセット（ローカル時刻）で、色のしきい値も Codex と同じ', async ($, on) => {
  mock.clock(on, { now: NOW })
  codexOk(on)
  mockUsage(on, [
    { kind: 'five_hour', percentUsed: 89.6, resetsAt: iso(3 * HOUR) }, // 丸めて 90% → 赤
    { kind: 'seven_day', percentUsed: 75, resetsAt: iso(3 * 24 * HOUR) }, // 75% → 警告
  ])
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const claudeSvgs = (await svgSources(ui)).slice(2)
  expect(claudeSvgs.length).toBe(2)
  expect(claudeSvgs[0]).toContain('使用済み：90% ／ 残り：10%')
  expect(claudeSvgs[0]).toContain('リセット：12/09 15:00')
  expect(claudeSvgs[0]).toContain('#f85149')
  expect(claudeSvgs[1]).toContain('使用済み：75% ／ 残り：25%')
  expect(claudeSvgs[1]).toContain('リセット：12/12 12:00')
  expect(claudeSvgs[1]).toContain('#f0883e')
  await ui.unmount()
})
