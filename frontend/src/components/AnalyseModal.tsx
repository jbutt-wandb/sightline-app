import { useId, useState } from 'react'
import type { AnalyzeMode } from '../api'
import Modal from './Modal'

export type AnalyseChoice = Extract<AnalyzeMode, 'auto' | 'windowed'>

const OPTIONS: { mode: AnalyseChoice; label: string; tag?: string; desc: string }[] = [
  {
    mode: 'auto',
    label: 'Auto',
    tag: 'Recommended',
    desc: 'Picks the best strategy for the video length.',
  },
  {
    mode: 'windowed',
    label: 'Windowed',
    desc: 'Analyses overlapping 90s windows and streams findings as they arrive.',
  },
]

interface Props {
  title: string
  intro?: string
  confirmLabel: string
  secondaryLabel?: string
  onConfirm: (mode: AnalyseChoice) => void
  onSecondary?: () => void
  onCancel: () => void
}

export default function AnalyseModal({
  title,
  intro,
  confirmLabel,
  secondaryLabel,
  onConfirm,
  onSecondary,
  onCancel,
}: Props) {
  const [mode, setMode] = useState<AnalyseChoice>('auto')
  const name = useId()
  return (
    <Modal title={title} onCancel={onCancel}>
      {intro && <p className="modal-text">{intro}</p>}
      <div className="mode-options" role="radiogroup" aria-label="Analysis mode">
        {OPTIONS.map((o) => (
          <label key={o.mode} className={`mode-option${mode === o.mode ? ' selected' : ''}`}>
            <input
              type="radio"
              name={name}
              value={o.mode}
              checked={mode === o.mode}
              onChange={() => setMode(o.mode)}
            />
            <span className="mode-option-title">
              {o.label}
              {o.tag && <span className="mode-option-tag">{o.tag}</span>}
            </span>
            <span className="mode-option-desc">{o.desc}</span>
          </label>
        ))}
      </div>
      <div className="modal-actions">
        <button className="snag-cancel-button" onClick={onCancel}>
          Cancel
        </button>
        {secondaryLabel && onSecondary && (
          <button className="snag-cancel-button" onClick={onSecondary}>
            {secondaryLabel}
          </button>
        )}
        <button className="analyze-button" onClick={() => onConfirm(mode)}>
          {confirmLabel}
        </button>
      </div>
    </Modal>
  )
}
