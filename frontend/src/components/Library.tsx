import { useCallback, useEffect, useMemo, useState } from 'react'
import type { DragEvent } from 'react'
import { DEFAULT_MAX_UPLOAD_MB, deleteVideo, listVideos, thumbnailUrl } from '../api'
import type { VideoInfo } from '../api'
import { formatTime } from '../format'
import AnalyseModal from './AnalyseModal'
import { Logo } from './AppHeader'
import Modal from './Modal'
import UploadTile, { useUploader } from './UploadZone'

const ACTIVE: ReadonlySet<VideoInfo['analysis_status']> = new Set([
  'pending',
  'uploading',
  'analyzing',
  'merging',
  'verifying',
])

type StatusKind = 'done' | 'active' | 'none' | 'error'
type Filter = 'all' | StatusKind
type Sort = 'newest' | 'findings' | 'name'

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'done', label: 'Analysed' },
  { id: 'active', label: 'Analysing' },
  { id: 'none', label: 'Not analysed' },
]

const BADGE_LABELS: Record<StatusKind, string> = {
  done: 'Analysed',
  active: 'Analysing',
  none: 'Not analysed',
  error: 'Error',
}

function statusKind(video: VideoInfo): StatusKind {
  if (video.analysis_status === 'done') return 'done'
  if (video.analysis_status === 'error') return 'error'
  if (ACTIVE.has(video.analysis_status)) return 'active'
  return 'none'
}

function relativeDate(iso: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((midnight(new Date()) - midnight(date)) / 86400000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return date.toLocaleDateString('en-GB', { weekday: 'short' })
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

function findingsLabel(n: number): string {
  return `${n} finding${n === 1 ? '' : 's'}`
}

function CardMeta({ video }: { video: VideoInfo }) {
  const kind = statusKind(video)
  if (kind === 'active') {
    const prefix =
      video.windows_total > 0
        ? `Window ${Math.min(video.windows_done + 1, video.windows_total)} of ${video.windows_total} · `
        : ''
    return (
      <div className="card-meta">
        {prefix}
        {findingsLabel(video.findings_total)} so far
      </div>
    )
  }
  if (kind === 'none') {
    return (
      <div className="card-meta spread">
        <span>No findings yet</span>
        <span className="analyse-hint">Analyse now</span>
      </div>
    )
  }
  if (kind === 'error') {
    return (
      <div className="card-meta">
        <span className="error-text">Analysis failed</span>
        {video.findings_total > 0 && <span>{findingsLabel(video.findings_total)}</span>}
      </div>
    )
  }
  const severities = [
    { key: 'high', label: 'high', count: video.severity_counts.high },
    { key: 'medium', label: 'med', count: video.severity_counts.medium },
    { key: 'low', label: 'low', count: video.severity_counts.low },
  ]
  return (
    <div className="card-meta">
      <span>{video.findings_total === 0 ? 'No findings' : findingsLabel(video.findings_total)}</span>
      {severities.map(
        (s) =>
          s.count > 0 && (
            <span key={s.key} className="sev-count">
              <span className={`sev-dot severity-${s.key}`} />
              {s.count} {s.label}
            </span>
          ),
      )}
    </div>
  )
}

export default function Library({
  onSelect,
  onOpenSnagTypes,
}: {
  onSelect: (video: VideoInfo) => void
  onOpenSnagTypes: () => void
}) {
  const [videos, setVideos] = useState<VideoInfo[] | null>(null)
  const [maxUploadMb, setMaxUploadMb] = useState(DEFAULT_MAX_UPLOAD_MB)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<Sort>('newest')
  const [filter, setFilter] = useState<Filter>('all')
  const [dragDepth, setDragDepth] = useState(0)
  const [pendingFiles, setPendingFiles] = useState<File[] | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<VideoInfo | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const refresh = useCallback(() => {
    listVideos()
      .then(({ videos: v, max_upload_mb }) => {
        setVideos(v)
        setMaxUploadMb(max_upload_mb)
        setError(null)
      })
      .catch((e: Error) => setError(e.message))
  }, [])

  useEffect(refresh, [refresh])

  const uploader = useUploader(refresh, maxUploadMb, setPendingFiles)

  const anyActive = videos?.some((v) => ACTIVE.has(v.analysis_status)) ?? false

  useEffect(() => {
    if (!anyActive) return
    const timer = setInterval(refresh, 2500)
    return () => clearInterval(timer)
  }, [anyActive, refresh])

  const shown = useMemo(() => {
    if (!videos) return null
    const query = search.trim().toLowerCase()
    const list = videos.filter(
      (v) =>
        (filter === 'all' || statusKind(v) === filter) &&
        (!query || v.name.toLowerCase().includes(query)),
    )
    if (sort === 'newest') list.sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at))
    else if (sort === 'findings') list.sort((a, b) => b.findings_total - a.findings_total)
    else list.sort((a, b) => a.name.localeCompare(b.name))
    return list
  }, [videos, search, sort, filter])

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragDepth(0)
    const files = Array.from(e.dataTransfer.files)
    if (files.length > 0) setPendingFiles(files)
  }

  const startUpload = (mode: 'auto' | 'windowed' | null) => {
    if (pendingFiles) uploader.upload(pendingFiles, mode)
    setPendingFiles(null)
  }

  const closeDelete = () => {
    if (deleting) return
    setDeleteTarget(null)
    setDeleteError(null)
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await deleteVideo(deleteTarget.id)
      setDeleteTarget(null)
      refresh()
    } catch (e) {
      setDeleteError((e as Error).message)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div
      className="library"
      onDragEnter={(e) => {
        e.preventDefault()
        setDragDepth((d) => d + 1)
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={() => setDragDepth((d) => Math.max(0, d - 1))}
      onDrop={onDrop}
    >
      {uploader.input}
      <header className="library-toolbar">
        <div className="toolbar-brand">
          <Logo />
          <span className="app-wordmark">Sightline</span>
        </div>
        <input
          className="toolbar-search"
          type="search"
          aria-label="Search inspections"
          placeholder="Search inspections…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <label className="toolbar-sort">
          Sort
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="newest">Newest first</option>
            <option value="findings">Most findings</option>
            <option value="name">Name</option>
          </select>
        </label>
        <button className="snag-types-button" onClick={onOpenSnagTypes}>
          Onboard Snag
        </button>
        <button
          className="new-inspection-button"
          onClick={uploader.openPicker}
          disabled={uploader.uploading}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M12 5v14" />
            <path d="M5 12h14" />
          </svg>
          New Inspection
        </button>
      </header>
      <main className="library-main">
        <div className="library-header-row">
          <h1 className="library-heading">
            All inspections <span className="library-count">· {videos?.length ?? 0}</span>
          </h1>
          {FILTERS.map((f) => (
            <button
              key={f.id}
              className={`filter-chip${filter === f.id ? ' active' : ''}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
        {error && <p className="error-text">Failed to load videos: {error}</p>}
        {videos && videos.length > 0 && shown?.length === 0 && (
          <p className="empty-text">No inspections match.</p>
        )}
        <div className="video-grid">
          {shown?.map((video) => {
            const kind = statusKind(video)
            return (
              <div key={video.id} className={`video-card${kind === 'active' ? ' analysing' : ''}`}>
                <button className="video-card-main" onClick={() => onSelect(video)}>
                  <div className="video-thumb-wrap">
                    <img
                      className="video-thumb"
                      src={thumbnailUrl(video.id)}
                      alt=""
                      loading="lazy"
                    />
                    <span className={`status-badge status-${kind}`}>{BADGE_LABELS[kind]}</span>
                    <span className="play-circle">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                    </span>
                    <span className="duration-chip">{formatTime(video.duration_s)}</span>
                    {kind === 'active' && (
                      <span
                        className={`progress-strip${video.windows_total === 0 ? ' indeterminate' : ''}`}
                      >
                        <span
                          style={
                            video.windows_total > 0
                              ? { width: `${(100 * video.windows_done) / video.windows_total}%` }
                              : undefined
                          }
                        />
                      </span>
                    )}
                  </div>
                  <div className="video-card-body">
                    <div className="video-card-title-row">
                      <span className="video-name" title={video.name}>
                        {video.name}
                      </span>
                      <span className="video-date">{relativeDate(video.uploaded_at)}</span>
                    </div>
                    <CardMeta video={video} />
                  </div>
                </button>
                <button
                  className="video-card-delete"
                  aria-label={`Delete ${video.name}`}
                  title="Delete video"
                  onClick={() => setDeleteTarget(video)}
                >
                  ×
                </button>
              </div>
            )
          })}
          {videos && (
            <UploadTile
              current={uploader.current}
              failures={uploader.failures}
              dragOver={dragDepth > 0}
              empty={videos.length === 0}
              maxUploadMb={maxUploadMb}
              onBrowse={uploader.openPicker}
              onDismissFailure={uploader.dismissFailure}
            />
          )}
        </div>
      </main>
      {pendingFiles && (
        <AnalyseModal
          title="Analyse after upload"
          intro={
            pendingFiles.length > 1
              ? `${pendingFiles.length} videos will be uploaded and analysed the same way.`
              : undefined
          }
          confirmLabel="Upload & analyse"
          secondaryLabel="Upload only"
          onConfirm={startUpload}
          onSecondary={() => startUpload(null)}
          onCancel={() => setPendingFiles(null)}
        />
      )}
      {deleteTarget && (
        <Modal title="Delete video" onCancel={closeDelete}>
          <p className="modal-text">
            Delete "{deleteTarget.name}"? This removes the video and its analysis and can't be
            undone.
          </p>
          {deleteError && <p className="error-text modal-error">{deleteError}</p>}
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
    </div>
  )
}
