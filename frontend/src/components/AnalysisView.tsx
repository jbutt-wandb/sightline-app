import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import {
  createFinding,
  deleteFinding,
  getAnalysis,
  markAllReviewed,
  needsCheck,
  startAnalysis,
  updateFinding,
} from '../api'
import type { Analysis, AnalyzeMode, Finding, NewFinding, VideoInfo } from '../api'
import AnalyzeBar from './AnalyzeBar'
import FindingsPanel, { DEFAULT_FILTERS } from './FindingsPanel'
import type { FindingFilters } from './FindingsPanel'
import TimelineStrip from './TimelineStrip'
import VideoPlayer from './VideoPlayer'

const RUNNING: ReadonlySet<string> = new Set([
  'pending',
  'uploading',
  'analyzing',
  'merging',
  'verifying',
])

const SIDEBAR_WIDTH_KEY = 'sightline.sidebarWidth'
const SIDEBAR_DEFAULT = 360
const SIDEBAR_MIN = 300
const SIDEBAR_MAX = 640

function clampSidebarWidth(width: number): number {
  const max = Math.min(SIDEBAR_MAX, Math.floor(window.innerWidth * 0.5))
  return Math.max(SIDEBAR_MIN, Math.min(width, max))
}

function restoreSidebarWidth(): number {
  try {
    const stored = localStorage.getItem(SIDEBAR_WIDTH_KEY)
    if (stored !== null) {
      const parsed = Number(stored)
      if (Number.isFinite(parsed)) return clampSidebarWidth(parsed)
    }
  } catch {
    // localStorage unavailable; fall through to default
  }
  return SIDEBAR_DEFAULT
}

export default function AnalysisView({ video, onBack }: { video: VideoInfo; onBack: () => void }) {
  const [analysis, setAnalysis] = useState<Analysis | null>(null)
  const [manual, setManual] = useState<Finding[]>([])
  const [startError, setStartError] = useState<string | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const [filters, setFilters] = useState<FindingFilters>(DEFAULT_FILTERS)
  const panelHoveredRef = useRef(false)
  const [sidebarWidth, setSidebarWidth] = useState(restoreSidebarWidth)
  const [resizing, setResizing] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  const sidebarWidthRef = useRef(sidebarWidth)
  sidebarWidthRef.current = sidebarWidth

  useEffect(() => {
    if (!resizing) return
    document.body.classList.add('col-resizing')
    return () => document.body.classList.remove('col-resizing')
  }, [resizing])

  const onResizerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    setResizing(true)
  }

  const onResizerPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    const body = e.currentTarget.parentElement
    const right = body ? body.getBoundingClientRect().right : window.innerWidth
    setSidebarWidth(clampSidebarWidth(right - e.clientX))
  }

  const onResizerPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    e.currentTarget.releasePointerCapture(e.pointerId)
    setResizing(false)
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidthRef.current))
    } catch {
      // localStorage unavailable; width just won't persist
    }
  }

  const onResizerReset = () => {
    setSidebarWidth(SIDEBAR_DEFAULT)
    try {
      localStorage.removeItem(SIDEBAR_WIDTH_KEY)
    } catch {
      // ignore
    }
  }

  const running = analysis !== null && RUNNING.has(analysis.status)

  const refresh = useCallback(() => {
    getAnalysis(video.id)
      .then((res) => {
        setAnalysis(res.analysis)
        setManual(res.manual)
      })
      .catch(() => {
        // transient poll failure; keep last state
      })
  }, [video.id])

  useEffect(refresh, [refresh])

  useEffect(() => {
    if (!running) return
    const timer = setInterval(refresh, 2000)
    return () => clearInterval(timer)
  }, [running, refresh])

  const onAnalyze = async (mode: AnalyzeMode) => {
    setStartError(null)
    try {
      await startAnalysis(video.id, mode)
      refresh()
    } catch (e) {
      setStartError((e as Error).message)
    }
  }

  const onAddSnag = useCallback(
    async (draft: NewFinding) => {
      await createFinding(video.id, draft)
      refresh()
    },
    [video.id, refresh],
  )

  const onDeleteFinding = useCallback(
    async (findingId: string) => {
      await deleteFinding(video.id, findingId)
      refresh()
    },
    [video.id, refresh],
  )

  const onUpdateFinding = useCallback(
    async (findingId: string, patch: NewFinding) => {
      await updateFinding(video.id, findingId, patch)
      refresh()
    },
    [video.id, refresh],
  )

  const onSetReviewed = useCallback(
    async (findingId: string, reviewed: boolean) => {
      await updateFinding(video.id, findingId, { reviewed })
      refresh()
    },
    [video.id, refresh],
  )

  const onMarkAllReviewed = useCallback(async () => {
    await markAllReviewed(video.id)
    refresh()
  }, [video.id, refresh])

  const seekTo = useCallback((seconds: number) => {
    const el = videoRef.current
    if (el) el.currentTime = seconds
  }, [])

  const getCurrentTime = useCallback(() => videoRef.current?.currentTime ?? null, [])

  const onTimeUpdate = useCallback(
    (seconds: number) => setCurrentTime(Math.round(seconds * 4) / 4),
    [],
  )

  const findings = useMemo(
    () => [...(analysis?.findings ?? []), ...manual].sort((a, b) => a.start_s - b.start_s),
    [analysis, manual],
  )

  const visibleFindings = useMemo(() => {
    const matched = findings.filter(
      (f) =>
        (filters.severity === 'all' || f.severity === filters.severity) &&
        (f.source === 'manual' ? filters.showManual : filters.showModel) &&
        (!filters.needsCheck || needsCheck(f)),
    )
    if (filters.sort === 'severity') {
      const rank = { high: 0, medium: 1, low: 2 }
      matched.sort((a, b) => rank[a.severity] - rank[b.severity] || a.start_s - b.start_s)
    } else if (filters.sort === 'confidence') {
      const key = (f: Finding) => (f.source === 'manual' ? 2 : f.confidence)
      matched.sort((a, b) => key(a) - key(b) || a.start_s - b.start_s)
    }
    return matched
  }, [findings, filters])

  useEffect(() => {
    if (expandedId !== null && !visibleFindings.some((f) => f.id === expandedId)) {
      setExpandedId(null)
    }
  }, [visibleFindings, expandedId])

  useEffect(() => {
    setCursor((c) =>
      c === null || visibleFindings.length === 0
        ? null
        : Math.min(c, visibleFindings.length - 1),
    )
  }, [visibleFindings])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target
      if (target instanceof HTMLElement) {
        const tag = target.tagName
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          tag === 'BUTTON' ||
          target.isContentEditable
        ) {
          return
        }
      }
      if (document.querySelector('.modal-overlay')) return
      if (e.key === 'Escape') {
        setExpandedId(null)
        return
      }
      if (visibleFindings.length === 0) return
      const down = e.key === 'j' || e.key === 'ArrowDown'
      const up = e.key === 'k' || e.key === 'ArrowUp'
      if (down || up) {
        e.preventDefault()
        const next =
          cursor === null
            ? down
              ? 0
              : visibleFindings.length - 1
            : Math.max(0, Math.min(cursor + (down ? 1 : -1), visibleFindings.length - 1))
        setCursor(next)
        document
          .getElementById(`finding-${visibleFindings[next].id}`)
          ?.scrollIntoView({ block: 'nearest' })
        return
      }
      if (e.key === 'Enter' && cursor !== null) {
        const finding = visibleFindings[cursor]
        if (finding) {
          e.preventDefault()
          setExpandedId(finding.id)
          seekTo(finding.start_s)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visibleFindings, cursor, seekTo])

  const activeId = useMemo(
    () =>
      visibleFindings.find((f) => currentTime >= f.start_s && currentTime <= f.end_s)?.id ?? null,
    [visibleFindings, currentTime],
  )

  useEffect(() => {
    if (activeId === null || panelHoveredRef.current) return
    document.getElementById(`finding-${activeId}`)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  const onPanelHoverChange = useCallback((hovered: boolean) => {
    panelHoveredRef.current = hovered
  }, [])

  const cursorId = cursor === null ? null : (visibleFindings[cursor]?.id ?? null)

  const needsCheckCount = useMemo(() => findings.filter(needsCheck).length, [findings])

  const onMarkerClick = useCallback(
    (finding: Finding) => {
      seekTo(finding.start_s)
      setExpandedId(finding.id)
      requestAnimationFrame(() => {
        document.getElementById(`finding-${finding.id}`)?.scrollIntoView({ block: 'nearest' })
      })
    },
    [seekTo],
  )

  return (
    <div className="analysis-view">
      <AnalyzeBar
        videoId={video.id}
        videoName={video.name}
        analysis={analysis}
        running={running}
        hasCompletedAnalysis={analysis ? analysis.status === 'done' : video.analysis_status === 'done'}
        startError={startError}
        findingsCount={findings.length}
        needsCheckCount={needsCheckCount}
        onBack={onBack}
        onAnalyze={onAnalyze}
        onMarkAllReviewed={onMarkAllReviewed}
      />
      <div
        className="analysis-body"
        style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}
      >
        <VideoPlayer videoId={video.id} videoRef={videoRef} onTimeUpdate={onTimeUpdate}>
          {(findings.length > 0 || analysis !== null) && (
            <TimelineStrip
              videoRef={videoRef}
              findings={visibleFindings}
              duration={video.duration_s}
              currentTime={currentTime}
              onMarkerClick={onMarkerClick}
            />
          )}
        </VideoPlayer>
        <div
          className={`sidebar-resizer${resizing ? ' dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize findings panel"
          onPointerDown={onResizerPointerDown}
          onPointerMove={onResizerPointerMove}
          onPointerUp={onResizerPointerEnd}
          onPointerCancel={onResizerPointerEnd}
          onDoubleClick={onResizerReset}
        />
        <FindingsPanel
          analysis={analysis}
          findings={visibleFindings}
          allFindings={findings}
          running={running}
          currentTime={currentTime}
          expandedId={expandedId}
          cursorId={cursorId}
          onExpandChange={setExpandedId}
          onHoverChange={onPanelHoverChange}
          filters={filters}
          onFiltersChange={setFilters}
          onSeek={seekTo}
          onAddSnag={onAddSnag}
          onDeleteFinding={onDeleteFinding}
          onUpdateFinding={onUpdateFinding}
          onSetReviewed={onSetReviewed}
          onMarkAllReviewed={onMarkAllReviewed}
          getCurrentTime={getCurrentTime}
          duration={video.duration_s}
        />
      </div>
    </div>
  )
}
