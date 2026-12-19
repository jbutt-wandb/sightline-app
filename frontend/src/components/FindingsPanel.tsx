import { useCallback, useMemo, useState } from 'react'
import { needsCheck } from '../api'
import type { Analysis, Finding, NewFinding, Severity } from '../api'
import { runningLabel } from './AnalyzeBar'
import FindingCard from './FindingCard'
import Modal from './Modal'
import SnagForm from './SnagForm'

export type FindingSort = 'time' | 'severity' | 'confidence'

export interface FindingFilters {
  severity: Severity | 'all'
  showModel: boolean
  showManual: boolean
  needsCheck: boolean
  sort: FindingSort
}

export const DEFAULT_FILTERS: FindingFilters = {
  severity: 'all',
  showModel: true,
  showManual: true,
  needsCheck: false,
  sort: 'time',
}

const SEVERITY_CHIPS: { value: Severity | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
]

interface Props {
  analysis: Analysis | null
  findings: Finding[]
  allFindings: Finding[]
  running: boolean
  currentTime: number
  expandedId: string | null
  cursorId: string | null
  onExpandChange: (findingId: string | null) => void
  onHoverChange: (hovered: boolean) => void
  filters: FindingFilters
  onFiltersChange: (filters: FindingFilters) => void
  onSeek: (seconds: number) => void
  onAddSnag: (draft: NewFinding) => Promise<void>
  onDeleteFinding: (findingId: string) => Promise<void>
  onUpdateFinding: (findingId: string, patch: NewFinding) => Promise<void>
  onSetReviewed: (findingId: string, reviewed: boolean) => Promise<void>
  onMarkAllReviewed: () => Promise<void>
  getCurrentTime: () => number | null
  duration: number
}

export default function FindingsPanel({
  analysis,
  findings,
  allFindings,
  running,
  currentTime,
  expandedId,
  cursorId,
  onExpandChange,
  onHoverChange,
  filters,
  onFiltersChange,
  onSeek,
  onAddSnag,
  onDeleteFinding,
  onUpdateFinding,
  onSetReviewed,
  onMarkAllReviewed,
  getCurrentTime,
  duration,
}: Props) {
  const [adding, setAdding] = useState(false)
  const [confirmingMarkAll, setConfirmingMarkAll] = useState(false)
  const [markingAll, setMarkingAll] = useState(false)
  const [markAllError, setMarkAllError] = useState<string | null>(null)

  const closeMarkAll = () => {
    if (markingAll) return
    setConfirmingMarkAll(false)
    setMarkAllError(null)
  }

  const confirmMarkAll = async () => {
    setMarkingAll(true)
    setMarkAllError(null)
    try {
      await onMarkAllReviewed()
      setConfirmingMarkAll(false)
    } catch (e) {
      setMarkAllError((e as Error).message)
    } finally {
      setMarkingAll(false)
    }
  }

  const onToggle = useCallback(
    (finding: Finding) => {
      const expanding = expandedId !== finding.id
      onExpandChange(expanding ? finding.id : null)
      if (expanding) onSeek(finding.start_s)
    },
    [expandedId, onExpandChange, onSeek],
  )

  const severitySummary = useMemo(() => {
    if (allFindings.length === 0) return null
    const counts = { high: 0, medium: 0, low: 0 }
    for (const f of allFindings) counts[f.severity]++
    return (['high', 'medium', 'low'] as const)
      .filter((s) => counts[s] > 0)
      .map((s) => `${counts[s]} ${s}`)
      .join(' · ')
  }, [allFindings])

  const hasManual = useMemo(() => allFindings.some((f) => f.source === 'manual'), [allFindings])
  const hasModel = useMemo(() => allFindings.some((f) => f.source === 'model'), [allFindings])
  const needsCheckCount = useMemo(() => allFindings.filter(needsCheck).length, [allFindings])

  return (
    <aside
      className="findings-panel"
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
    >
      <div className="findings-header">
        <h2 className="findings-heading">Findings</h2>
        {severitySummary && <span className="severity-summary">{severitySummary}</span>}
        <button className="add-snag-button" onClick={() => setAdding(true)} disabled={adding}>
          + Add snag
        </button>
      </div>
      {allFindings.length > 0 && (
        <div className="findings-controls">
          <div className="chip-group" role="group" aria-label="Filter by severity">
            {SEVERITY_CHIPS.map(({ value, label }) => (
              <button
                key={value}
                className={`filter-chip compact${filters.severity === value ? ' active' : ''}`}
                aria-pressed={filters.severity === value}
                onClick={() => onFiltersChange({ ...filters, severity: value })}
              >
                {label}
              </button>
            ))}
          </div>
          {hasModel && (
            <button
              className={`filter-chip compact conf-filter-chip${filters.needsCheck ? ' active' : ''}`}
              aria-pressed={filters.needsCheck}
              title="Show only low-confidence snags you haven't checked yet"
              onClick={() => onFiltersChange({ ...filters, needsCheck: !filters.needsCheck })}
            >
              Needs check
            </button>
          )}
          {needsCheckCount > 0 && (
            <button
              className="mark-all-checked"
              title="Mark every snag that needs checking as checked"
              onClick={() => setConfirmingMarkAll(true)}
            >
              Mark all as checked
            </button>
          )}
          {hasManual && (
            <div className="chip-group" role="group" aria-label="Filter by source">
              <button
                className={`filter-chip compact${filters.showModel ? ' active' : ''}`}
                aria-pressed={filters.showModel}
                onClick={() => onFiltersChange({ ...filters, showModel: !filters.showModel })}
              >
                AI
              </button>
              <button
                className={`filter-chip compact${filters.showManual ? ' active' : ''}`}
                aria-pressed={filters.showManual}
                onClick={() => onFiltersChange({ ...filters, showManual: !filters.showManual })}
              >
                Manual
              </button>
            </div>
          )}
          <select
            className="findings-sort"
            aria-label="Sort findings"
            value={filters.sort}
            onChange={(e) => onFiltersChange({ ...filters, sort: e.target.value as FindingSort })}
          >
            <option value="time">By time</option>
            <option value="severity">By severity</option>
            <option value="confidence">By confidence</option>
          </select>
        </div>
      )}
      {adding && (
        <SnagForm
          initialStart={getCurrentTime() ?? 0}
          getCurrentTime={getCurrentTime}
          duration={duration}
          onSave={async (draft) => {
            await onAddSnag(draft)
            setAdding(false)
          }}
          onCancel={() => setAdding(false)}
        />
      )}
      {running && analysis && (
        <div className="analysis-progress-card">
          <span className="spinner" aria-hidden="true" />
          <div className="analysis-progress-text">
            <p className="analysis-progress-title">Analysing video…</p>
            <p className="analysis-progress-detail">{runningLabel(analysis)}</p>
            <p className="analysis-progress-note">
              This runs on the server — keep this page open to watch results arrive.
            </p>
          </div>
        </div>
      )}
      {!analysis && allFindings.length === 0 && (
        <p className="empty-text">No analysis yet. Hit Analyse to inspect this video.</p>
      )}
      {analysis?.status === 'done' && allFindings.length === 0 && (
        <p className="empty-text">No snags detected.</p>
      )}
      {allFindings.length > 0 && findings.length === 0 && (
        <p className="empty-text">No findings match.</p>
      )}
      <ul className="findings-list">
        {findings.map((finding) => (
          <FindingCard
            key={finding.id}
            finding={finding}
            expanded={expandedId === finding.id}
            active={currentTime >= finding.start_s && currentTime <= finding.end_s}
            cursored={cursorId === finding.id}
            onToggle={onToggle}
            onDelete={onDeleteFinding}
            onSeek={onSeek}
            onEdit={onUpdateFinding}
            onSetReviewed={onSetReviewed}
            getCurrentTime={getCurrentTime}
            duration={duration}
          />
        ))}
      </ul>
      {confirmingMarkAll && (
        <Modal title="Mark all as checked" onCancel={closeMarkAll}>
          <p className="modal-text">
            Mark {needsCheckCount} snag{needsCheckCount === 1 ? '' : 's'} as checked? This records
            that you've reviewed them.
          </p>
          {markAllError && <p className="error-text modal-error">{markAllError}</p>}
          <div className="modal-actions">
            <button className="snag-cancel-button" onClick={closeMarkAll} disabled={markingAll}>
              Cancel
            </button>
            <button className="analyze-button" onClick={confirmMarkAll} disabled={markingAll}>
              {markingAll ? 'Marking…' : 'Mark as checked'}
            </button>
          </div>
        </Modal>
      )}
    </aside>
  )
}
