// セッション内の描画用状態。取得結果のうち、割合・窓種別・resetsAt・取得時刻・状態種別だけを持つ。
export type UsageCacheState = {
  v: 1
  lastSuccess: {
    fiveHour: { usedPercent: number; resetsAt: number | null } | null
    weekly: { usedPercent: number; resetsAt: number | null } | null
    fetchedAt: number
    seq?: number
  } | null
  lastAttempt: {
    at: number
    error: 'cli-missing' | 'not-logged-in' | 'timeout' | 'failed' | null
    reason?: 'launch-refused' | 'protocol' | 'exited' | null
  } | null
  lockedAt: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'codex-usage': { cache: Shaped<UsageCacheState> }
  }
}
