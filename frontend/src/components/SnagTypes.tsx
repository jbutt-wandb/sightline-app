import { useEffect, useRef, useState } from 'react'
import {
  createTaughtSnag,
  deleteTaughtSnag,
  listTaughtSnags,
  setTaughtSnagEnabled,
  taughtExampleUrl,
} from '../api'
import type { TaughtSnag, TaughtSnagCreated, TaughtSnagList } from '../api'
import { invalidateCategories, useCategories } from '../categories'
import { Logo } from './AppHeader'
import Modal from './Modal'

const MAX_IMAGES = 4
const MAX_IMAGE_MB = 10
const MAX_VIDEO_MB = 100
const MAX_VIDEO_S = 60
const NEW_CATEGORY = '__new__'

function mb(bytes: number): string {
  return `${Math.round(bytes / 1048576)} MB`
}

/** Resolves the duration of a video file via a detached <video> element. */
function videoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const probe = document.createElement('video')
    probe.preload = 'metadata'
    probe.onloadedmetadata = () => {
      URL.revokeObjectURL(url)
      resolve(probe.duration)
    }
    probe.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Could not read the video file.'))
    }
    probe.src = url
  })
}

// Mirrors backend/teach.py IMAGE_EXTS/VIDEO_EXTS (the source of truth), for files
// whose browser-reported MIME type is empty (.mkv, .heic on some platforms).
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.bmp']
const VIDEO_EXTS = ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']

function mediaKind(file: File): 'image' | 'video' | null {
  if (file.type.startsWith('image/')) return 'image'
  if (file.type.startsWith('video/')) return 'video'
  const dot = file.name.lastIndexOf('.')
  const ext = dot === -1 ? '' : file.name.slice(dot).toLowerCase()
  if (IMAGE_EXTS.includes(ext)) return 'image'
  if (VIDEO_EXTS.includes(ext)) return 'video'
  return null
}

async function checkMedia(files: File[]): Promise<string | null> {
  const images = files.filter((f) => mediaKind(f) === 'image')
  const videos = files.filter((f) => mediaKind(f) === 'video')
  if (images.length + videos.length !== files.length) {
    return 'Only images or a video can be used as examples.'
  }
  if (images.length > 0 && videos.length > 0) {
    return 'Use either images or one video, not both.'
  }
  if (videos.length > 1) return 'Only one example video is allowed.'
  if (images.length > MAX_IMAGES) return `At most ${MAX_IMAGES} example images.`
  for (const img of images) {
    if (img.size > MAX_IMAGE_MB * 1048576) {
      return `${img.name} is ${mb(img.size)} — the image limit is ${MAX_IMAGE_MB} MB.`
    }
  }
  if (videos.length === 1) {
    const video = videos[0]
    if (video.size > MAX_VIDEO_MB * 1048576) {
      return `${video.name} is ${mb(video.size)} — the video limit is ${MAX_VIDEO_MB} MB.`
    }
    try {
      const duration = await videoDuration(video)
      if (duration > MAX_VIDEO_S) {
        return `${video.name} is ${Math.round(duration)}s long — the limit is ${MAX_VIDEO_S}s.`
      }
    } catch {
      // let the server be the judge if metadata can't be read locally
    }
  }
  return null
}

function costLabel(usd: number): string {
  return usd >= 0.005 ? `$${usd.toFixed(2)}` : '<$0.01'
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'uploading'; percent: number }
  | { kind: 'compiling' }
  | { kind: 'done'; result: TaughtSnagCreated }

function TeachForm({ onTaught, onClose }: { onTaught: () => void; onClose: () => void }) {
  const { categories } = useCategories()
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [category, setCategory] = useState('other')
  const [newLabel, setNewLabel] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [error, setError] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const fileInput = useRef<HTMLInputElement>(null)

  const busy = phase.kind === 'uploading' || phase.kind === 'compiling'

  const addFiles = async (picked: FileList | null) => {
    if (!picked || picked.length === 0) return
    const next = [...files, ...Array.from(picked)]
    const problem = await checkMedia(next)
    if (problem) {
      setError(problem)
      return
    }
    setError(null)
    setFiles(next)
  }

  const submit = async () => {
    const trimmedName = name.trim()
    const trimmedText = text.trim()
    if (!trimmedName) return setError('Give the snag type a name.')
    if (!trimmedText) return setError('Describe what the AI should look for.')
    if (category === NEW_CATEGORY && !newLabel.trim()) {
      return setError('Name the new category.')
    }
    if (files.length === 0) {
      return setError('Add at least one example image or a short clip.')
    }
    setError(null)
    setPhase({ kind: 'uploading', percent: 0 })
    try {
      const result = await createTaughtSnag(
        {
          name: trimmedName,
          text: trimmedText,
          categorySlug: category === NEW_CATEGORY ? undefined : category,
          newCategoryLabel: category === NEW_CATEGORY ? newLabel.trim() : undefined,
          files,
        },
        (percent) =>
          setPhase(percent >= 100 ? { kind: 'compiling' } : { kind: 'uploading', percent }),
      )
      if (category === NEW_CATEGORY) invalidateCategories()
      setPhase({ kind: 'done', result })
      onTaught()
    } catch (e) {
      setPhase({ kind: 'idle' })
      setError((e as Error).message)
    }
  }

  if (phase.kind === 'done') {
    const { snag, notice } = phase.result
    return (
      <section className="teach-card">
        <h2 className="teach-title">Taught: {snag.name}</h2>
        <p className="teach-success">
          Compiled into a detection spec — every future analysis will look for it
          {notice ? '' : '.'}
          {notice && <span className="teach-notice"> {notice}</span>}
        </p>
        <dl className="taught-spec">
          <dt>Visual appearance</dt>
          <dd>{snag.spec.visual_appearance}</dd>
          <dt>Where to look</dt>
          <dd>{snag.spec.where_to_look}</dd>
          <dt>Easily confused with</dt>
          <dd>{snag.spec.confusable_with}</dd>
        </dl>
        <div className="snag-form-actions">
          <button className="analyze-button" onClick={onClose}>
            Done
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="teach-card snag-form">
      <h2 className="teach-title">Add Snag</h2>
      <label className="teach-field">
        Name
        <input
          value={name}
          maxLength={60}
          placeholder="e.g. Protective film left on"
          onChange={(e) => setName(e.target.value)}
          disabled={busy}
        />
      </label>
      <label className="teach-field">
        What should the AI look for?
        <textarea
          value={text}
          maxLength={2000}
          rows={4}
          placeholder="Describe what it looks like and where it appears — not instructions. e.g. Wrinkled translucent blue film clinging to appliance fronts and window frames, often with peeling corners."
          onChange={(e) => setText(e.target.value)}
          disabled={busy}
        />
      </label>
      <div className="snag-form-row">
        <label className="teach-field">
          Category
          <select value={category} onChange={(e) => setCategory(e.target.value)} disabled={busy}>
            {categories.map((c) => (
              <option key={c.slug} value={c.slug}>
                {c.label}
              </option>
            ))}
            <option value={NEW_CATEGORY}>New category…</option>
          </select>
        </label>
        {category === NEW_CATEGORY && (
          <label className="teach-field">
            New category name
            <input
              value={newLabel}
              maxLength={40}
              placeholder="e.g. Handover leftovers"
              onChange={(e) => setNewLabel(e.target.value)}
              disabled={busy}
            />
          </label>
        )}
      </div>
      <div className="teach-field">
        Examples
        <input
          ref={fileInput}
          type="file"
          accept="image/*,video/*"
          multiple
          hidden
          onChange={(e) => {
            void addFiles(e.target.files)
            e.target.value = ''
          }}
        />
        <div className="teach-media">
          {files.map((f, i) => (
            <span key={`${f.name}-${i}`} className="teach-media-item">
              {f.name} · {mb(f.size)}
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                onClick={() => setFiles(files.filter((_, n) => n !== i))}
                disabled={busy}
              >
                ×
              </button>
            </span>
          ))}
          <button
            type="button"
            className="teach-add-media"
            onClick={() => fileInput.current?.click()}
            disabled={busy}
          >
            + Add images or a short clip
          </button>
        </div>
        <span className="teach-hint">
          Up to {MAX_IMAGES} images ({MAX_IMAGE_MB} MB each) or one video (≤{MAX_VIDEO_S}s). Used
          once to compile the spec; they never leave this machine afterwards.
        </span>
      </div>
      {error && <p className="error-text teach-error">{error}</p>}
      <div className="snag-form-actions">
        <button className="snag-cancel-button" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button className="analyze-button" onClick={submit} disabled={busy}>
          {phase.kind === 'uploading'
            ? `Uploading… ${phase.percent}%`
            : phase.kind === 'compiling'
              ? 'Checking & compiling…'
              : 'Add snag'}
        </button>
      </div>
    </section>
  )
}

function SnagRow({
  snag,
  labels,
  canEnable,
  onToggle,
  onDelete,
}: {
  snag: TaughtSnag
  labels: Record<string, string>
  canEnable: boolean
  onToggle: (enabled: boolean) => void
  onDelete: () => void
}) {
  const [showSpec, setShowSpec] = useState(false)
  const blocked = !snag.enabled && !canEnable
  return (
    <li className="taught-row">
      <div className="taught-row-head">
        <label
          className="taught-toggle"
          title={
            blocked
              ? 'Enabled limit reached — disable another snag type first'
              : snag.enabled
                ? 'Looked for in every analysis'
                : 'Not currently looked for'
          }
        >
          <input
            type="checkbox"
            checked={snag.enabled}
            disabled={blocked}
            onChange={(e) => onToggle(e.target.checked)}
            aria-label={`${snag.name} enabled`}
          />
          <span className="taught-switch" aria-hidden="true" />
        </label>
        <span className="taught-name">{snag.name}</span>
        <span className="category-chip">{labels[snag.category_slug] ?? snag.category_slug}</span>
        <span className="taught-cost">Compiled for {costLabel(snag.compile_usage.est_cost_usd)}</span>
        <button className="taught-spec-button" onClick={() => setShowSpec((s) => !s)}>
          {showSpec ? 'Hide spec' : 'View spec'}
        </button>
        <button className="taught-delete" aria-label={`Delete ${snag.name}`} onClick={onDelete}>
          ×
        </button>
      </div>
      {snag.example_count > 0 && (
        <div className="taught-thumbs">
          {Array.from({ length: snag.example_count }, (_, n) => (
            <img key={n} src={taughtExampleUrl(snag.id, n)} alt="" loading="lazy" />
          ))}
        </div>
      )}
      {showSpec && (
        <dl className="taught-spec">
          <dt>Visual appearance</dt>
          <dd>{snag.spec.visual_appearance}</dd>
          <dt>Where to look</dt>
          <dd>{snag.spec.where_to_look}</dd>
          <dt>Easily confused with</dt>
          <dd>{snag.spec.confusable_with}</dd>
        </dl>
      )}
    </li>
  )
}

export default function SnagTypes({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<TaughtSnagList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [teaching, setTeaching] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<TaughtSnag | null>(null)
  const [deleting, setDeleting] = useState(false)
  const { labels } = useCategories()

  const refresh = () => {
    listTaughtSnags()
      .then((d) => {
        setData(d)
        setError(null)
      })
      .catch((e: Error) => setError(e.message))
  }

  useEffect(refresh, [])

  const snags = data?.snags ?? []
  const maxEnabled = data?.max_enabled ?? 20
  const enabledCount = snags.filter((s) => s.enabled).length

  const toggle = async (snag: TaughtSnag, enabled: boolean) => {
    try {
      await setTaughtSnagEnabled(snag.id, enabled)
      refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await deleteTaughtSnag(deleteTarget.id)
      setDeleteTarget(null)
      refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="snag-types">
      <header className="library-toolbar">
        <button className="back-button" onClick={onBack}>
          ← Library
        </button>
        <div className="toolbar-brand">
          <Logo />
          <span className="app-wordmark">Snag Types</span>
        </div>
        <span className="taught-count">
          {enabledCount} of {maxEnabled} enabled
        </span>
        {!teaching && (
          <button className="new-inspection-button" onClick={() => setTeaching(true)}>
            Add Snag
          </button>
        )}
      </header>
      <main className="snag-types-main">
        {error && <p className="error-text">{error}</p>}
        {teaching && <TeachForm onTaught={refresh} onClose={() => setTeaching(false)} />}
        {data && snags.length === 0 && !teaching && (
          <p className="empty-text">
            Teach Sightline your own snag types — give it example photos or a short clip plus a
            description, and every future analysis will look for them.
          </p>
        )}
        <ul className="taught-list">
          {snags.map((snag) => (
            <SnagRow
              key={snag.id}
              snag={snag}
              labels={labels}
              canEnable={enabledCount < maxEnabled}
              onToggle={(enabled) => void toggle(snag, enabled)}
              onDelete={() => setDeleteTarget(snag)}
            />
          ))}
        </ul>
      </main>
      {deleteTarget && (
        <Modal title="Delete snag type" onCancel={() => !deleting && setDeleteTarget(null)}>
          <p className="modal-text">
            Delete "{deleteTarget.name}"? Future analyses will no longer look for it. Findings
            already recorded keep their category.
          </p>
          <div className="modal-actions">
            <button
              className="snag-cancel-button"
              onClick={() => setDeleteTarget(null)}
              disabled={deleting}
            >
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
