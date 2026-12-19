import { memo, useState } from 'react'
import { isLowConfidence, needsCheck } from '../api'
import type { Finding, NewFinding } from '../api'
import { useCategories } from '../categories'
import { formatTime, humanizeCategory } from '../format'
import Modal from './Modal'
import SnagForm from './SnagForm'

interface Props {
  finding: Finding
  expanded: boolean
  active: boolean
  cursored: boolean
  onToggle: (finding: Finding) => void
  onDelete: (findingId: string) => Promise<void>
  onEdit: (findingId: string, patch: NewFinding) => Promise<void>
  onSetReviewed: (findingId: string, reviewed: boolean) => Promise<void>
  onSeek: (seconds: number) => void
  getCurrentTime: () => number | null
  duration: number
}

function FindingCard({
  finding,
  expanded,
  active,
  cursored,
  onToggle,
  onDelete,
  onEdit,
  onSetReviewed,
  onSeek,
  getCurrentTime,
  duration,
}: Props) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [ticking, setTicking] = useState(false)
  const [tickError, setTickError] = useState<string | null>(null)
  const { labels } = useCategories()
  const manual = finding.source === 'manual'
  const severityLabel = `${finding.severity.charAt(0).toUpperCase()}${finding.severity.slice(1)} severity`
  const unchecked = needsCheck(finding)
  const showTick = unchecked || (expanded && isLowConfidence(finding))
  const confidencePct = Math.round(finding.confidence * 100)

  const toggleReviewed = async () => {
    setTicking(true)
    setTickError(null)
    try {
      await onSetReviewed(finding.id, !finding.reviewed)
    } catch (e) {
      setTickError((e as Error).message)
    } finally {
      setTicking(false)
    }
  }

  const closeDelete = () => {
    if (deleting) return
    setConfirmingDelete(false)
    setDeleteError(null)
  }

  const confirmDelete = async () => {
    setDeleting(true)
    setDeleteError(null)
    try {
      await onDelete(finding.id)
      setConfirmingDelete(false)
    } catch (e) {
      setDeleteError((e as Error).message)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <li
      id={`finding-${finding.id}`}
      className={`finding-card${active ? ' active' : ''}${cursored ? ' cursored' : ''}${unchecked ? ' low-confidence' : ''}${showTick ? ' has-check' : ''}`}
    >
      {showTick && (
        <button
          type="button"
          role="checkbox"
          aria-checked={finding.reviewed}
          className={`check-toggle${finding.reviewed ? ' checked' : ''}`}
          aria-label={finding.reviewed ? 'Mark as unchecked' : 'Mark as checked'}
          title={
            finding.reviewed
              ? 'Checked · untick to flag this snag for review again'
              : "Mark as checked — records that you've reviewed this snag"
          }
          disabled={ticking}
          onClick={toggleReviewed}
        >
          <svg
            viewBox="0 0 24 24"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m4 13 5 5L20 7" />
          </svg>
        </button>
      )}
      <button className="finding-row" onClick={() => onToggle(finding)} aria-expanded={expanded}>
        <span className="finding-row-main">
          <span
            className={`severity-dot severity-${finding.severity}`}
            role="img"
            title={severityLabel}
            aria-label={severityLabel}
          />
          <span className="finding-title">{finding.title}</span>
        </span>
        <span className="finding-row-meta">
          <span className="category-chip">{humanizeCategory(finding.category, labels)}</span>
          {manual && <span className="manual-chip">Manual</span>}
          {finding.edited && <span className="edited-chip">Edited</span>}
          {unchecked && (
            <span
              className="conf-chip"
              title="Low confidence — review this finding, then tick it, edit it or delete it"
              aria-label="Low confidence — review this finding, then tick it, edit it or delete it"
            >
              Check · {confidencePct}%
            </span>
          )}
          <span className="finding-time">
            {formatTime(finding.start_s)}–{formatTime(finding.end_s)}
          </span>
        </span>
      </button>
      {expanded &&
        (editing ? (
          <SnagForm
            initial={finding}
            notePlaceholder={manual ? 'Note (optional)' : 'Reasoning (optional)'}
            getCurrentTime={getCurrentTime}
            duration={duration}
            onSave={async (draft) => {
              await onEdit(finding.id, draft)
              setEditing(false)
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <div className="finding-detail">
            <button
              type="button"
              className="replay-button"
              aria-label={`Replay from ${formatTime(finding.start_s)}`}
              title={`Replay from ${formatTime(finding.start_s)}`}
              onClick={(e) => {
                e.stopPropagation()
                onSeek(finding.start_s)
              }}
            >
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M5 4v16" />
                <path d="M19 18v-5a5 5 0 0 0-5-5H8" />
                <path d="m11 5-3 3 3 3" />
              </svg>
            </button>
            <p>{finding.description}</p>
            {finding.reasoning && (
              <p>
                <span className="detail-label">{manual ? 'Inspector note' : 'Reasoning'}</span>
                {finding.reasoning}
              </p>
            )}
            <p>
              <span className="detail-label">Location</span>
              {finding.location_hint}
            </p>
            {!manual && (
              <p className={unchecked ? 'confidence-line low' : 'confidence-line'}>
                <span className="detail-label">Confidence</span>
                {confidencePct}%
              </p>
            )}
            <div className="finding-actions">
              <button className="finding-action" onClick={() => setEditing(true)}>
                Edit
              </button>
              <button
                className="finding-action finding-action-delete"
                onClick={() => setConfirmingDelete(true)}
              >
                Delete
              </button>
            </div>
          </div>
        ))}
      {tickError && <p className="error-text review-error">Couldn't update: {tickError}</p>}
      {confirmingDelete && (
        <Modal title="Delete finding" onCancel={closeDelete}>
          <p className="modal-text">Delete "{finding.title}"? This can't be undone.</p>
          {deleteError && <p className="error-text modal-error">Delete failed: {deleteError}</p>}
          <div className="modal-actions">
            <button className="snag-cancel-button" onClick={closeDelete} disabled={deleting}>
              Cancel
            </button>
            <button className="danger-button" onClick={confirmDelete} disabled={deleting}>
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </Modal>
      )}
    </li>
  )
}

export default memo(FindingCard)
