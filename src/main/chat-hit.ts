import { orbHit } from './window-hit'
import type { Point } from './window-position'
export interface HitRect { x: number; y: number; width: number; height: number }
export interface ChatHitGeometry { controls: HitRect; captions: HitRect; approval: HitRect; input: HitRect }
export interface ChatHitPanels { input: boolean; captions: boolean; approval?: boolean }
const defaults: ChatHitGeometry = {
  controls: { x: 8, y: 265, width: 304, height: 83 }, captions: { x: 16, y: 360, width: 288, height: 104 },
  approval: { x: 0, y: 0, width: 0, height: 0 }, input: { x: 16, y: 474, width: 288, height: 38 },
}
function contains(r: HitRect, x: number, y: number) { return r.width > 0 && r.height > 0 && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height }
export function validGeometry(value: unknown): value is ChatHitGeometry {
  if (!value || typeof value !== 'object') return false
  const g = value as ChatHitGeometry
  return (['controls', 'captions', 'approval', 'input'] as const).every(key => {
    const r = g[key]
    return !!r && [r.x,r.y,r.width,r.height].every(n => Number.isFinite(n) && n >= 0 && n <= 520) && r.x + r.width <= 320 && r.y + r.height <= 520
  })
}
export function chatHit(cursor: Point, bounds: Point, panels: ChatHitPanels, chrome = true, geometry: ChatHitGeometry = defaults) {
  const x = cursor.x - bounds.x, y = cursor.y - bounds.y
  if (orbHit(cursor, bounds)) return true
  if (!chrome) return false
  if (contains(geometry.controls, x, y)) return true
  if (panels.approval) return contains(geometry.approval, x, y)
  return panels.captions && contains(geometry.captions, x, y) || panels.input && contains(geometry.input, x, y)
}
