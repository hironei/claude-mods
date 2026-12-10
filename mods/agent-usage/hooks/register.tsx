// 配線のみ: フックの登録と、取得サービス・描画の接続。
// 取得は lib/fetcher、判定は lib/usage、描画は lib/view に置く。

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { UsageCacheState } from '../types'
import { INTERVAL_MS, REDRAW_MS, createUsageService } from './lib/fetcher'
import type { UsageService } from './lib/fetcher'
import type { ClaudeWindows, UsageView } from './lib/usage'
import {
  EMPTY_CACHE,
  buildClaudeView,
  buildView,
  claudeExpiry,
  displayNow,
  newClaudeClock,
  newDisplayClock,
  parseClaudeLimits,
} from './lib/usage'
import { buildBand } from './lib/view'

const COMMAND = 'agent-usage'
const CONFIG_KEY = 'agent-usage.enabled'

// 描画用の状態。形を変えるときは shape のタグを変える（再読み込みをまたいで残るため）。
const cacheState = atom({ plugin: 'agent-usage', key: 'cache' } as const, EMPTY_CACHE as UsageCacheState, {
  shape: 'cache-1',
})

type Runtime = {
  service: UsageService | null
  interval: { cancel: () => void } | null
  /** 30 秒ごとの再描画要求だけ（取得はしない）。 */
  redraw: { cancel: () => void } | null
  first: { cancel: () => void } | null
  /** エンジンの OS が Windows か。未判定は null。 */
  isWindows: boolean | null
  /** 直近に描画用の状態へ入れたキャッシュ（不要な書き込みを避けるため）。 */
  lastShown: string
  /** 描画に使う現在時刻の単調化（時計の巻き戻りで期限切れが戻らないようにする）。 */
  displayClock: ReturnType<typeof newDisplayClock>
  /** Claude の期限切れの記憶（枠ごとの最大のリセット時刻。Codex の取得成功とは独立）。 */
  claudeClock: ReturnType<typeof newClaudeClock>
}

/** Windows の Desktop だけを対象にするため、エンジンの OS を判定する（結果は保持する）。 */
async function checkWindows($: EngineInterface, runtime: Runtime): Promise<boolean> {
  if (runtime.isWindows === null) {
    const machine = await $.session.machine()
    runtime.isWindows = machine.sysname === 'Windows_NT'
  }
  return runtime.isWindows
}

/**
 * Claude の使用量（直近の API 応答が報告した 5h / 7d）を読む。外部通信はせず、キャッシュにも書かない。
 * 呼び出しに失敗したら null（未取得扱い）にして、例外は外へ出さない。
 */
async function readClaude($: EngineInterface): Promise<ClaudeWindows | null> {
  try {
    const usage = await $.session.usage()
    return parseClaudeLimits(usage.rateLimits)
  } catch {
    return null
  }
}

// 定期取得を止め、起動中の子プロセスを閉じる。
async function stop(runtime: Runtime) {
  runtime.first?.cancel()
  runtime.first = null
  runtime.interval?.cancel()
  runtime.interval = null
  runtime.redraw?.cancel()
  runtime.redraw = null
  const service = runtime.service
  runtime.service = null
  await service?.dispose()
}

// 定期取得を始める。$ を渡す先はファイル先頭の関数にする必要がある（validate の規則）。
async function launch($: EngineInterface, runtime: Runtime) {
  // 再開始（resume など）で二重にならないよう、残っているものを先に止める。
  await stop(runtime)

  const service = createUsageService({
    // $ の名詞は値として渡せないため、呼び出しごとに $.noun.verb(...) と書く。
    process: {
      open: request => $.process.open(request),
      send: args => $.process.send(args),
      read: args => $.process.read(args),
      close: args => $.process.close(args),
    },
    store: {
      get: (key, init) => $.store.get(key, init),
      set: (key, value, init) => $.store.set(key, value, init),
    },
    after: (ms, fn) => $.clock.after(ms, fn),
    now: () => $.clock.now(),
  })
  runtime.service = service
  runtime.displayClock = newDisplayClock()

  // 周期ごとの処理（これが取得のきっかけの全て）。
  //  1. 有効、Windows、Desktop が現在接続中なら、取得を試みる（共有キャッシュが新しければ取得しない）。
  //  2. 取得したかどうかにかかわらず、共有キャッシュを読んで描画用の状態へ入れ、再描画を要求する。
  //     期限切れの表示は、描画時の現在時刻で判定されるため、この再描画で更新される。
  const run = async () => {
    try {
      if (runtime.service !== service) return
      if (!(await checkWindows($, runtime))) return
      const surfaces = await $.session.surfaces()
      // 新しい取得は Desktop が接続中のときだけ。切断中でも、追跡中の子の終了確認とロックの解除は行う。
      if (surfaces.includes('desktop')) await service.tick()
      else await service.cleanup()

      const cache = await service.read()
      const shown = JSON.stringify(cache)
      if (shown !== runtime.lastShown) {
        runtime.lastShown = shown
        await update($, cacheState, () => cache)
      }
      $.ui.invalidate('ui.render')
    } catch {
      // 取得・描画の失敗で Claude Code の動作に影響させない。
    }
  }

  const tick = () => {
    void run()
  }
  // 最初の 1 回はセッション開始の処理を待たせず、別のタイマーで実行する。
  runtime.first = $.clock.after(1000, tick)
  runtime.interval = $.clock.every(INTERVAL_MS, tick)
  // 期限切れの表示を早く切り替えるための、再描画の要求だけの周期（取得はしない）。
  runtime.redraw = $.clock.every(REDRAW_MS, () => {
    try {
      $.ui.invalidate('ui.render')
    } catch {
      // 再描画の失敗で Claude Code の動作に影響させない。
    }
  })
}

export const register: Register = (on, options) => {
  const isEnabled = options.enabled !== false
  const showClaude = options.showClaude !== false
  const runtime: Runtime = {
    service: null,
    interval: null,
    redraw: null,
    first: null,
    isWindows: null,
    lastShown: '',
    displayClock: newDisplayClock(),
    claudeClock: newClaudeClock(),
  }

  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: COMMAND,
        description: 'Codex と Claude の使用量表示を切り替える（on / off / status）',
        argumentHint: '[on|off|status]',
      })
      if (isEnabled) await launch($, runtime)
    } catch {
      // 登録・開始に失敗しても、セッションの開始は妨げない。
    }
    return next(e)
  })

  // /clear は会話の区切りで、session.start は再び発火しない。取得は続ける。
  // それ以外（終了、unload、resume、再起動）では定期取得と子プロセスを止める。
  on('session.end', async (_$, e, next) => {
    try {
      if (e.reason !== 'clear') await stop(runtime)
    } catch {
      // 後始末の失敗は無視する。
    }
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    try {
      const arg = e.args.trim().toLowerCase()
      if (arg === 'on' || arg === 'off') {
        // 設定（/config の enabled）を書き換える。反映のためこの Mod は再読み込みされる。
        const result = await $.config.set({ key: CONFIG_KEY, value: arg === 'on' })
        if (result.deny !== undefined) {
          return { text: `切り替えできませんでした（${result.deny}）`, isTextDisplayOnly: true }
        }
        return {
          text: arg === 'on' ? '有効にしました。' : '無効にしました。',
          isTextDisplayOnly: true,
        }
      }
      if (arg === '' || arg === 'status') {
        return {
          text: `現在は${isEnabled ? '有効' : '無効'}です（Claude 使用量の併記: ${showClaude ? '表示' : '非表示'}）。/${COMMAND} on|off で切り替えます。`,
          isTextDisplayOnly: true,
        }
      }
      return { text: `使い方: /${COMMAND} [on|off|status]`, isTextDisplayOnly: true }
    } catch {
      return { text: 'コマンドを実行できませんでした。', isTextDisplayOnly: true }
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    try {
      // Windows の Desktop 以外（terminal 等）や、アンケート表示中、無効時は何も描かない。
      if (!isEnabled || e.surface !== 'desktop' || e.props.hasSurvey) return next(e)
      if (!(await checkWindows($, runtime))) return next(e)

      const now = await $.clock.now()
      const cache = await read($, cacheState)
      const shownNow = displayNow(runtime.displayClock, cache, now)
      // Claude の取得は Codex の取得・失敗とは独立。無効なら session.usage() も呼ばない。
      let claude: UsageView | null = null
      if (showClaude) {
        const windows = await readClaude($)
        // Claude の期限判定は、Codex ではなく、枠ごとに覚えた期限切れのリセット時刻で行う。
        claude = buildClaudeView(windows, now, claudeExpiry(runtime.claudeClock, windows, now))
      }
      return buildBand($.ui.resolve(e), buildView(cache, now, INTERVAL_MS, shownNow), claude)
    } catch {
      return next(e)
    }
  })
}
