import { useState } from 'react'
import { reportUrl } from '../api'
import type { Analysis, AnalyzeMode } from '../api'
import AnalyseModal from './AnalyseModal'
import Modal from './Modal'

interface Props {
  videoId: string
  videoName: string
  analysis: Analysis | null
  running: boolean
  hasCompletedAnalysis: boolean
  startError: string | null
  findingsCount: number
  needsCheckCount: number
  onBack: () => void
  onAnalyze: (mode: AnalyzeMode) => void
  onMarkAllReviewed: () => Promise<void>
}

export function runningLabel(analysis: Analysis): string {
  if (analysis.mode === 'windowed' && analysis.status === 'analyzing') {
    const { windows_done, windows_total, current_range } = analysis.progress
    const range = current_range ? ` · ${current_range[0]}–${current_range[1]}s` : ''
    return `Window ${windows_done}/${windows_total}${range}`
  }
  const labels: Partial<Record<Analysis['status'], string>> = {
    pending: 'Queued…',
    uploading: 'Uploading…',
    merging: 'Merging…',
    verifying: 'Scoring confidence…',
  }
  return labels[analysis.status] ?? 'Analysing…'
}

export default function AnalyzeBar({
  videoId,
  videoName,
  analysis,
  running,
  hasCompletedAnalysis,
  startError,
  findingsCount,
  needsCheckCount,
  onBack,
  onAnalyze,
  onMarkAllReviewed,
}: Props) {
  const [choosingMode, setChoosingMode] = useState(false)
  const [checkGateOpen, setCheckGateOpen] = useState(false)
  const [markingAll, setMarkingAll] = useState(false)
  const [markAllError, setMarkAllError] = useState<string | null>(null)

  const closeCheckGate = () => {
    if (markingAll) return
    setCheckGateOpen(false)
    setMarkAllError(null)
  }

  const markAllFromGate = async () => {
    setMarkingAll(true)
    setMarkAllError(null)
    try {
      await onMarkAllReviewed()
      setCheckGateOpen(false)
    } catch (e) {
      setMarkAllError((e as Error).message)
    } finally {
      setMarkingAll(false)
    }
  }

  return (
    <header className="top-bar">
      <button className="back-button" onClick={onBack}>
        ← Library
      </button>
      <span className="top-bar-title" title={videoName}>
        {videoName}
      </span>
      <div className="top-bar-status">
        {running && analysis && <span className="pulse">{runningLabel(analysis)}</span>}
        {analysis?.status === 'done' && (
          <span className="done-summary">
            {findingsCount} finding{findingsCount === 1 ? '' : 's'}
            {findingsCount > analysis.findings.length
              ? ` (${findingsCount - analysis.findings.length} manual)`
              : ''}
          </span>
        )}
        {analysis?.status === 'error' && (
          <span className="error-text">Analysis failed: {analysis.error ?? 'unknown error'}</span>
        )}
        {startError && <span className="error-text">{startError}</span>}
      </div>
      <div className="analyze-controls">
        {findingsCount > 0 ? (
          <a
            className="report-link"
            href={reportUrl(videoId)}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (needsCheckCount > 0) {
                e.preventDefault()
                setCheckGateOpen(true)
              }
            }}
          >
            Report
          </a>
        ) : (
          <a className="report-link disabled" aria-disabled="true">
            Report
          </a>
        )}
        <button
          className="analyze-button"
          onClick={() => setChoosingMode(true)}
          disabled={running}
        >
          {hasCompletedAnalysis ? 'Re-analyse' : 'Analyse'}
        </button>
      </div>
      {checkGateOpen && (
        <Modal title="Snags need checking" onCancel={closeCheckGate}>
          <p className="modal-text">
            {needsCheckCount} low-confidence snag{needsCheckCount === 1 ? " hasn't" : "s haven't"}{' '}
            been checked yet. Review each one and tick it, or mark them all as checked, before
            building the report.
          </p>
          {markAllError && <p className="error-text modal-error">{markAllError}</p>}
          <div className="modal-actions">
            <button className="snag-cancel-button" onClick={closeCheckGate} disabled={markingAll}>
              Cancel
            </button>
            <button className="analyze-button" onClick={markAllFromGate} disabled={markingAll}>
              {markingAll ? 'Marking…' : 'Mark all as checked'}
            </button>
          </div>
        </Modal>
      )}
      {choosingMode && (
        <AnalyseModal
          title={hasCompletedAnalysis ? 'Re-analyse video' : 'Analyse video'}
          intro={
            hasCompletedAnalysis
              ? 'This video has already been analysed. Re-running will replace the AI findings (manual snags are kept) and cost API credits.'
              : undefined
          }
          confirmLabel={hasCompletedAnalysis ? 'Re-analyse' : 'Analyse'}
          onCancel={() => setChoosingMode(false)}
          onConfirm={(mode) => {
            setChoosingMode(false)
            onAnalyze(mode)
          }}
        />
      )}
    </header>
  )
}
