import { expect, mock, test } from 'claude-code/testing'

import { ringSvg } from '../hooks/lib/view'
import type { Cache } from '../hooks/lib/usage'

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

test('Desktop: 1 行にリングと Codex / 5h / 7d / 使用済み% を出し、詳細はリングのツールチップに持つ', async ($, on) => {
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

test('Desktop: 片枠だけ取れたとき、取れた枠だけ描き、欠落枠のリングは存在しない', async ($, on) => {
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
