import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Category, Finding, NewFinding, Severity } from '../api'
import { formatTime, humanizeCategory, parseTime } from '../format'

const CATEGORIES: Category[] = [
  'paint_defect',
  'wall_damage',
  'lighting',
  'fixture_damage',
  'flooring',
  'joinery',
  'plumbing',
  'windows_doors',
  'cleanliness',
  'other',
]

interface Props {
  /** When set, the form edits this finding: fields are prefilled from it. */
  initial?: Finding
  initialStart?: number
  notePlaceholder?: string
  getCurrentTime: () => number | null
  duration: number
  onSave: (draft: NewFinding) => Promise<void>
  onCancel: () => void
}

export default function SnagForm({
  initial,
  initialStart = 0,
  notePlaceholder = 'Note (optional)',
  getCurrentTime,
  duration,
  onSave,
  onCancel,
}: Props) {
  const [title, setTitle] = useState(initial?.title ?? '')
  const [category, setCategory] = useState<Category>(initial?.category ?? 'other')
  const [severity, setSeverity] = useState<Severity>(initial?.severity ?? 'low')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [location, setLocation] = useState(initial?.location_hint ?? '')
  const [start, setStart] = useState(formatTime(initial ? initial.start_s : initialStart))
  const [end, setEnd] = useState(formatTime(initial ? initial.end_s : initialStart + 5))
  const [note, setNote] = useState(initial?.reasoning ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const fillFromPlayhead = (set: (value: string) => void) => {
    const t = getCurrentTime()
    if (t !== null) set(formatTime(t))
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!title.trim()) {
      setError('Title is required.')
      return
    }
    const startS = parseTime(start)
    const endS = parseTime(end)
    if (startS === null || endS === null) {
      setError('Times must be in mm:ss format.')
      return
    }
    if (endS < startS) {
      setError('End time must not be before start time.')
      return
    }
    if (endS > duration) {
      setError(`End time is past the end of the video (${formatTime(duration)}).`)
      return
    }
    setError(null)
    setSaving(true)
    try {
      const reasoning = note.trim()
      await onSave({
        title: title.trim(),
        category,
        severity,
        description: description.trim(),
        location_hint: location.trim(),
        start_s: startS,
        end_s: endS,
        // When editing, always send reasoning so it can be cleared.
        ...(initial || reasoning ? { reasoning } : {}),
      })
    } catch (err) {
      setError((err as Error).message)
      setSaving(false)
    }
  }

  return (
    <form className="snag-form" onSubmit={submit}>
      <input
        aria-label="Title"
        placeholder="Title"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        autoFocus
      />
      <div className="snag-form-row">
        <select
          aria-label="Category"
          value={category}
          onChange={(e) => setCategory(e.target.value as Category)}
        >
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {humanizeCategory(c)}
            </option>
          ))}
        </select>
        <select
          aria-label="Severity"
          value={severity}
          onChange={(e) => setSeverity(e.target.value as Severity)}
        >
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
        </select>
      </div>
      <textarea
        aria-label="Description"
        placeholder="Description"
        rows={2}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
      <input
        aria-label="Location"
        placeholder="Location (e.g. kitchen, left wall)"
        value={location}
        onChange={(e) => setLocation(e.target.value)}
      />
      <div className="snag-form-row">
        <label className="snag-time-field">
          Start (mm:ss)
          <span className="snag-time-input">
            <input value={start} onChange={(e) => setStart(e.target.value)} />
            <button
              type="button"
              className="time-now-button"
              title="Use current video time"
              onClick={(e) => {
                e.preventDefault()
                fillFromPlayhead(setStart)
              }}
            >
              Now
            </button>
          </span>
        </label>
        <label className="snag-time-field">
          End (mm:ss)
          <span className="snag-time-input">
            <input value={end} onChange={(e) => setEnd(e.target.value)} />
            <button
              type="button"
              className="time-now-button"
              title="Use current video time"
              onClick={(e) => {
                e.preventDefault()
                fillFromPlayhead(setEnd)
              }}
            >
              Now
            </button>
          </span>
        </label>
      </div>
      <textarea
        aria-label="Note"
        placeholder={notePlaceholder}
        rows={2}
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      {error && <p className="error-text snag-form-error">{error}</p>}
      <div className="snag-form-actions">
        <button type="button" className="snag-cancel-button" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <button type="submit" className="analyze-button" disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}
