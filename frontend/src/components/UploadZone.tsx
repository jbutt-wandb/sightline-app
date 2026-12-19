import { useRef, useState } from 'react'
import { DEFAULT_MAX_UPLOAD_MB, startAnalysis, uploadVideo } from '../api'
import type { AnalyzeMode } from '../api'

export interface UploadProgress {
  name: string
  index: number
  total: number
  percent: number
}

export interface UploadFailure {
  id: number
  name: string
  message: string
}

interface QueueItem {
  file: File
  mode: AnalyzeMode | null
}

export function useUploader(
  onUploaded: () => void,
  maxUploadMb = DEFAULT_MAX_UPLOAD_MB,
  onPick?: (files: File[]) => void,
) {
  const [current, setCurrent] = useState<UploadProgress | null>(null)
  const [failures, setFailures] = useState<UploadFailure[]>([])
  const inputRef = useRef<HTMLInputElement>(null)
  const queueRef = useRef<QueueItem[]>([])
  const busyRef = useRef(false)
  const failureId = useRef(0)

  const run = async () => {
    busyRef.current = true
    let index = 0
    while (queueRef.current.length > 0) {
      const { file, mode } = queueRef.current.shift()!
      index += 1
      const total = index + queueRef.current.length
      setCurrent({ name: file.name, index, total, percent: 0 })
      try {
        const info = await uploadVideo(file, (percent) =>
          setCurrent((c) => (c ? { ...c, percent } : c)),
        )
        if (mode) {
          try {
            await startAnalysis(info.id, mode)
          } catch (e) {
            addFailure(file.name, `analysis failed to start: ${(e as Error).message}`)
          }
        }
        onUploaded()
      } catch (e) {
        addFailure(file.name, (e as Error).message)
      }
    }
    setCurrent(null)
    busyRef.current = false
  }

  const addFailure = (name: string, message: string) => {
    failureId.current += 1
    setFailures((f) => [...f, { id: failureId.current, name, message }])
  }

  const upload = (files: FileList | File[], mode: AnalyzeMode | null = null) => {
    const limitBytes = maxUploadMb * 1024 * 1024
    const added: QueueItem[] = []
    for (const file of Array.from(files)) {
      if (file.size > limitBytes) {
        const mb = Math.round(file.size / 1048576)
        addFailure(file.name, `${mb} MB exceeds the ${maxUploadMb} MB limit`)
      } else {
        added.push({ file, mode })
      }
    }
    if (added.length === 0) return
    queueRef.current.push(...added)
    if (busyRef.current) {
      setCurrent((c) => (c ? { ...c, total: c.total + added.length } : c))
    } else {
      void run()
    }
  }

  const input = (
    <input
      ref={inputRef}
      type="file"
      accept="video/*"
      multiple
      hidden
      onChange={(e) => {
        const files = Array.from(e.target.files ?? [])
        if (files.length > 0) {
          if (onPick) onPick(files)
          else upload(files)
        }
        e.target.value = ''
      }}
    />
  )

  return {
    uploading: current !== null,
    current,
    failures,
    dismissFailure: (id: number) => setFailures((f) => f.filter((x) => x.id !== id)),
    input,
    openPicker: () => {
      if (!busyRef.current) inputRef.current?.click()
    },
    upload,
  }
}

export default function UploadTile({
  current,
  failures,
  dragOver,
  empty,
  maxUploadMb,
  onBrowse,
  onDismissFailure,
}: {
  current: UploadProgress | null
  failures: UploadFailure[]
  dragOver: boolean
  empty: boolean
  maxUploadMb: number
  onBrowse: () => void
  onDismissFailure: (id: number) => void
}) {
  const uploading = current !== null
  return (
    <div
      className={`upload-tile${dragOver ? ' drag-over' : ''}${uploading ? ' busy' : ''}`}
    >
      <button
        type="button"
        className="upload-tile-main"
        onClick={onBrowse}
        disabled={uploading}
      >
        <svg
          width="32"
          height="32"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--accent)"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 16V4" />
          <path d="m6 10 6-6 6 6" />
          <path d="M4 20h16" />
        </svg>
        <span className="upload-tile-title">New Inspection</span>
        {current ? (
          <span className="upload-progress">
            <span className="upload-progress-bar">
              <span style={{ width: `${current.percent}%` }} />
            </span>
            <span className="upload-progress-label">
              Uploading {current.name}… {current.percent}%
            </span>
            {current.total > 1 && (
              <span className="upload-progress-count">
                {current.index} of {current.total}
              </span>
            )}
          </span>
        ) : (
          <span className="upload-tile-hint">
            Drop videos or <span className="upload-link">browse</span> · up to {maxUploadMb} MB
          </span>
        )}
        {empty && !uploading && (
          <span className="upload-tile-empty">
            No inspections yet — upload a walkthrough video to get started.
          </span>
        )}
      </button>
      {failures.length > 0 && (
        <ul className="upload-failures">
          {failures.map((f) => (
            <li key={f.id}>
              <span className="upload-failure-text">
                {f.name}: {f.message}
              </span>
              <button
                type="button"
                className="upload-failure-dismiss"
                aria-label={`Dismiss upload error for ${f.name}`}
                onClick={() => onDismissFailure(f.id)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
