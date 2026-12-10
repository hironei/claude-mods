// UI: 円形リングを 1 行に並べる（Codex | Claude）。入力欄の上の帯（AbovePrompt）に描く。
// 詳細（使用済み・残り・リセット日時、失敗の理由）は、Svg の <title> によるツールチップで見せる。
// ツールチップはリング（または状態ラベル横の「i」）自体のホバーで出て、離れれば消える。

import type { Elements } from 'claude-code'

import type { Level, RingView, UsageView } from './usage'

export type DesktopElements = Elements['desktop']

const RADIUS = 6
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

// Svg は theme キーを使えないため、明暗どちらの背景でも読める色を選ぶ。
const RING_COLOR: Record<Level, string> = {
  normal: '#3fb950',
  warn: '#f0883e',
  danger: '#f85149',
}

// 文字は theme キーを使い、テーマ（ライト/ダーク）に追従させる。
const TEXT_COLOR: Record<Level, string> = {
  normal: 'success',
  warn: 'warning',
  danger: 'error',
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * ツールチップ用の透明な当たり判定と <title>。
 * 行は改行で区切る（複数行として表示されるかは Svg を描く側に依存し、API は規定していない）。
 */
function tooltip(lines: readonly string[]): string {
  const text = escapeXml(lines.join('\n'))
  return `<title>${text}</title><rect x="0" y="0" width="16" height="16" fill="#000" fill-opacity="0"><title>${text}</title></rect>`
}

/** 使用済み割合のリング。0% は空、100% は全周。割合が null のときは点線の枠だけ。 */
export function ringSvg(percent: number | null, level: Level | null, lines: readonly string[] = []): string {
  const track = `<circle cx="8" cy="8" r="${RADIUS}" fill="none" stroke="#808080" stroke-opacity="0.4" stroke-width="2.5"${
    percent === null ? ' stroke-dasharray="2 2.4"' : ''
  }/>`

  let arc = ''
  if (percent !== null && level !== null) {
    const clamped = Math.min(100, Math.max(0, percent))
    const dash = ((CIRCUMFERENCE * clamped) / 100).toFixed(2)
    arc =
      `<circle cx="8" cy="8" r="${RADIUS}" fill="none" stroke="${RING_COLOR[level]}" stroke-width="2.5"` +
      ` stroke-dasharray="${dash} ${CIRCUMFERENCE.toFixed(2)}" transform="rotate(-90 8 8)"/>`
  }

  const tip = lines.length === 0 ? '' : tooltip(lines)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">${track}${arc}${tip}</svg>`
}

/** 状態ラベルの横に置く「i」アイコン。ホバーで失敗の理由などを出す。 */
export function infoSvg(lines: readonly string[]): string {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">' +
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="#808080" stroke-width="1.2"/>' +
    '<rect x="7.2" y="7" width="1.6" height="5" fill="#808080"/><circle cx="8" cy="4.8" r="1" fill="#808080"/>' +
    `${tooltip(lines)}</svg>`
  )
}

function percentText(ring: RingView): string {
  return ring.percent === null ? '--%' : `${ring.percent}%`
}

/** 通常行に描く枠。応答に含まれなかった枠（missing）は描かない。 */
export function visibleRings(view: UsageView): RingView[] {
  return view.rings.filter(ring => ring.state !== 'missing')
}

/** 1 つのサービス分（名前、リング、ラベル）。折り返さず 1 行に収める。 */
function section(els: DesktopElements, name: string, view: UsageView) {
  const { Box, Text, Svg } = els

  return (
    <Box key={`section-${name}`} flexDirection="row" flexWrap="nowrap" alignItems="center" gap={2}>
      <Text bold wrap="truncate-end">
        {name}
      </Text>
      {visibleRings(view).map(ring => (
        <Box key={`ring-${ring.label}`} flexDirection="row" flexWrap="nowrap" alignItems="center" gap={1}>
          <Svg
            source={ringSvg(ring.percent, ring.level, ring.detail)}
            alt={`${ring.detail[0]} ${percentText(ring)}`}
            width={16}
            height={16}
            isInteractive
          />
          <Text wrap="truncate-end">{ring.label}</Text>
          {ring.level === null ? (
            <Text dimColor wrap="truncate-end">
              {percentText(ring)}
            </Text>
          ) : (
            <Text color={TEXT_COLOR[ring.level]} wrap="truncate-end">
              {percentText(ring)}
            </Text>
          )}
          {ring.note !== null && (
            <Text dimColor wrap="truncate-end">
              {ring.note}
            </Text>
          )}
          {ring.remaining !== null && (
            <Text dimColor wrap="truncate-end">
              {ring.remaining}
            </Text>
          )}
        </Box>
      ))}
      {view.tags.length > 0 && (
        <Box key="tag" flexDirection="row" flexWrap="nowrap" alignItems="center" gap={1}>
          {view.tags.map(tag => (
            <Text key={tag} color="warning" wrap="truncate-end">
              [{tag}]
            </Text>
          ))}
          <Svg
            source={infoSvg(view.tagDetail)}
            alt={view.tagDetail.join(' ')}
            width={16}
            height={16}
            isInteractive
          />
        </Box>
      )}
    </Box>
  )
}

/** Codex と、あれば Claude を、`|` 区切りで 1 行に並べる。claude が null なら Claude と `|` を出さない。 */
export function buildBand(els: DesktopElements, codex: UsageView, claude: UsageView | null) {
  const { Box, Text } = els

  return (
    <Box flexDirection="row" flexWrap="nowrap" alignItems="center" gap={2}>
      {section(els, 'Codex', codex)}
      {claude !== null && (
        <Text key="separator" dimColor wrap="truncate-end">
          |
        </Text>
      )}
      {claude !== null && section(els, 'Claude', claude)}
    </Box>
  )
}
