import type { ReactNode, RefObject } from 'react'
import { streamUrl } from '../api'

interface Props {
  videoId: string
  videoRef: RefObject<HTMLVideoElement | null>
  onTimeUpdate: (seconds: number) => void
  children?: ReactNode
}

export default function VideoPlayer({ videoId, videoRef, onTimeUpdate, children }: Props) {
  return (
    <div className="video-panel">
      <div className="video-stack">
        <video
          ref={videoRef}
          className="video-player"
          src={streamUrl(videoId)}
          controls
          onTimeUpdate={(e) => onTimeUpdate(e.currentTarget.currentTime)}
        />
        {children}
      </div>
    </div>
  )
}
