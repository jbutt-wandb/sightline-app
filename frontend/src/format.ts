import type { Category } from './api'

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Parses "mm:ss" (or bare seconds) into seconds; null when the text isn't a valid time. */
export function parseTime(text: string): number | null {
  const trimmed = text.trim()
  const match = /^(\d+):([0-5]?\d)$/.exec(trimmed)
  if (match) return Number(match[1]) * 60 + Number(match[2])
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  return null
}

export function humanizeCategory(category: Category, labels?: Record<string, string>): string {
  const label = labels?.[category]
  if (label) return label
  const text = category.replace(/_/g, ' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}
