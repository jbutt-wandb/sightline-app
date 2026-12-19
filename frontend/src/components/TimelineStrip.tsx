import { memo, useEffect, useMemo, useState } from 'react'
import type { RefObject } from 'react'
import type { Finding } from '../api'
import { formatTime } from '../format'

interface Props {
  videoRef: RefObject<HTMLVideoElement | null>
  findings: Finding[]
  duration: number
  currentTime: number
  onMarkerClick: (finding: Finding) => void
}

const STRIP_HEIGHT = 14
const LANE_GAP = 1
const MIN_MARKER_PX = 6
const MARKER_GAP_PX = 2
const MAX_LANES = 3

interface Marker {
  finding: Finding
  left: number
  width: number
  lane: number
}

function TimelineStrip({ videoRef, findings, duration, currentTime, onMarkerClick }: Props) {
  const [width, setWidth] = useState(0)

  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    setWidth(el.clientWidth)
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) setWidth(rect.width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [videoRef])

  const markers = useMemo<Marker[]>(() => {
    if (width <= 0 || duration <= 0) return []
    const byStart = [...findings].sort((a, b) => a.start_s - b.start_s)
    const laneEnds: number[] = []
    return byStart.map((finding) => {
      const span = Math.max(finding.end_s - finding.start_s, 0)
      const w = Math.max((span / duration) * width, MIN_MARKER_PX)
      const left = Math.min((finding.start_s / duration) * width, Math.max(width - w, 0))
      let lane = laneEnds.findIndex((end) => end <= left)
      if (lane === -1) {
        if (laneEnds.length < MAX_LANES) {
          lane = laneEnds.length
          laneEnds.push(0)
        } else {
          lane = laneEnds.indexOf(Math.min(...laneEnds))
        }
      }
      laneEnds[lane] = left + w + MARKER_GAP_PX
      return { finding, left, width: w, lane }
    })
  }, [findings, duration, width])

  const laneCount = markers.reduce((max, m) => Math.max(max, m.lane + 1), 1)
  const laneHeight = (STRIP_HEIGHT - (laneCount - 1) * LANE_GAP) / laneCount
  const playheadLeft =
    duration > 0 ? (Math.min(Math.max(currentTime, 0), duration) / duration) * width : 0

  return (
    <div className="timeline-strip" style={{ width, height: STRIP_HEIGHT }}>
      {markers.map(({ finding, left, width: w, lane }) => {
        const active = currentTime >= finding.start_s && currentTime <= finding.end_s
        const severity = `${finding.severity.charAt(0).toUpperCase()}${finding.severity.slice(1)}`
        const label = `${severity} · ${finding.title} · ${formatTime(finding.start_s)}`
        return (
          <button
            key={finding.id}
            className={`timeline-marker severity-${finding.severity}${active ? ' active' : ''}`}
            style={{
              left,
              width: w,
              top: lane * (laneHeight + LANE_GAP),
              height: laneHeight,
            }}
            title={label}
            aria-label={label}
            onClick={() => onMarkerClick(finding)}
          />
        )
      })}
      <div className="timeline-playhead" style={{ left: playheadLeft }} aria-hidden="true" />
    </div>
  )
}

export default memo(TimelineStrip)
