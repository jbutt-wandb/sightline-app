/** Category slugs are dynamic (builtin + user-taught); validated server-side. */
export type Category = string

export interface CategoryInfo {
  slug: string
  label: string
  builtin: boolean
}

export type Severity = 'low' | 'medium' | 'high'

export type FindingSource = 'model' | 'manual'

export interface Finding {
  id: string
  category: Category
  severity: Severity
  title: string
  description: string
  reasoning: string
  start_s: number
  end_s: number
  confidence: number
  location_hint: string
  source: FindingSource
  verified: boolean
  reviewed: boolean
  edited?: boolean
}

export const LOW_CONFIDENCE = 0.6

export function isLowConfidence(f: Finding): boolean {
  return f.source === 'model' && f.confidence < LOW_CONFIDENCE
}

export function needsCheck(f: Finding): boolean {
  return isLowConfidence(f) && !f.reviewed
}

export interface NewFinding {
  title: string
  category: Category
  severity: Severity
  description: string
  location_hint: string
  start_s: number
  end_s: number
  reasoning?: string
}

export interface Progress {
  windows_done: number
  windows_total: number
  current_range: [number, number] | null
}

export interface Usage {
  input_tokens: number
  output_tokens: number
  est_cost_usd: number
}

export type AnalysisStatus =
  | 'pending'
  | 'uploading'
  | 'analyzing'
  | 'merging'
  | 'verifying'
  | 'done'
  | 'error'

export type AnalyzeMode = 'auto' | 'direct' | 'windowed'

export interface Analysis {
  status: AnalysisStatus
  mode: 'direct' | 'windowed'
  progress: Progress
  findings: Finding[]
  error: string | null
  usage: Usage
}

export interface SeverityCounts {
  low: number
  medium: number
  high: number
}

export interface VideoInfo {
  id: string
  name: string
  duration_s: number
  width: number
  height: number
  analysis_status: 'none' | AnalysisStatus
  uploaded_at: string
  findings_total: number
  severity_counts: SeverityCounts
  windows_done: number
  windows_total: number
}

/** FastAPI's validation errors send detail as an array of {msg, ...}; render it readably. */
function detailText(detail: unknown): string | null {
  if (!detail) return null
  if (Array.isArray(detail)) {
    const msgs = detail.map((d) =>
      d && typeof d === 'object' && 'msg' in d ? String((d as { msg: unknown }).msg) : String(d),
    )
    return msgs.filter(Boolean).join('; ') || null
  }
  return String(detail)
}

async function errorFrom(res: Response): Promise<Error> {
  let detail = `${res.status} ${res.statusText}`
  try {
    const body = await res.json()
    detail = detailText(body.detail) ?? detail
  } catch {
    // keep status text
  }
  return new Error(detail)
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) throw await errorFrom(res)
  return res.json() as Promise<T>
}

export const DEFAULT_MAX_UPLOAD_MB = 500

export interface VideoList {
  videos: VideoInfo[]
  max_upload_mb: number
}

export async function listVideos(): Promise<VideoList> {
  return request<VideoList>('/api/videos')
}

export function uploadVideo(
  file: File,
  onProgress?: (percent: number) => void,
): Promise<VideoInfo> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/videos')
    xhr.responseType = 'json'
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(Math.round((100 * e.loaded) / e.total))
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as VideoInfo)
      } else {
        const body = xhr.response as { detail?: unknown } | null
        reject(new Error(detailText(body?.detail) ?? `${xhr.status} ${xhr.statusText}`))
      }
    }
    xhr.onerror = () => reject(new Error('Network error during upload'))
    const form = new FormData()
    form.append('file', file)
    xhr.send(form)
  })
}

export async function deleteVideo(id: string): Promise<void> {
  await request<{ deleted: boolean }>(`/api/videos/${id}`, { method: 'DELETE' })
}

export function streamUrl(id: string): string {
  return `/api/videos/${id}/stream`
}

export function thumbnailUrl(id: string): string {
  return `/api/videos/${id}/thumbnail`
}

export async function startAnalysis(id: string, mode: AnalyzeMode): Promise<void> {
  const res = await fetch(`/api/videos/${id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  })
  if (res.status === 409) throw new Error('An analysis is already running for this video.')
  if (!res.ok) throw await errorFrom(res)
}

export interface AnalysisResponse {
  analysis: Analysis | null
  manual: Finding[]
}

export async function getAnalysis(id: string): Promise<AnalysisResponse> {
  return request<AnalysisResponse>(`/api/videos/${id}/analysis`)
}

export async function createFinding(id: string, finding: NewFinding): Promise<Finding> {
  return request<Finding>(`/api/videos/${id}/findings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(finding),
  })
}

export async function updateFinding(
  id: string,
  findingId: string,
  patch: Partial<NewFinding> & { reviewed?: boolean },
): Promise<Finding> {
  return request<Finding>(`/api/videos/${id}/findings/${findingId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
}

export async function markAllReviewed(id: string): Promise<number> {
  const body = await request<{ marked: number }>(
    `/api/videos/${id}/findings/mark-reviewed`,
    { method: 'POST' },
  )
  return body.marked
}

export async function deleteFinding(id: string, findingId: string): Promise<void> {
  const res = await fetch(`/api/videos/${id}/findings/${findingId}`, { method: 'DELETE' })
  if (!res.ok) throw await errorFrom(res)
}

export function reportUrl(id: string): string {
  return `/api/videos/${id}/report`
}

export async function listCategories(): Promise<CategoryInfo[]> {
  const body = await request<{ categories: CategoryInfo[] }>('/api/categories')
  return body.categories
}

export interface DetectionSpec {
  visual_appearance: string
  where_to_look: string
  confusable_with: string
}

export interface TaughtSnag {
  id: string
  name: string
  user_text: string
  category_slug: string
  enabled: boolean
  spec: DetectionSpec
  example_count: number
  created_at: string
  screen_probability: number
  compile_usage: Usage
}

export interface TaughtSnagList {
  snags: TaughtSnag[]
  max_enabled: number
}

export async function listTaughtSnags(): Promise<TaughtSnagList> {
  return request<TaughtSnagList>('/api/taught-snags')
}

export interface NewTaughtSnag {
  name: string
  text: string
  categorySlug?: string
  newCategoryLabel?: string
  files: File[]
}

export interface TaughtSnagCreated {
  snag: TaughtSnag
  notice?: string
}

export function createTaughtSnag(
  input: NewTaughtSnag,
  onProgress?: (percent: number) => void,
): Promise<TaughtSnagCreated> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/taught-snags')
    xhr.responseType = 'json'
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(Math.round((100 * e.loaded) / e.total))
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as TaughtSnagCreated)
      } else {
        const body = xhr.response as { detail?: unknown } | null
        reject(new Error(detailText(body?.detail) ?? `${xhr.status} ${xhr.statusText}`))
      }
    }
    xhr.onerror = () => reject(new Error('Network error during upload'))
    const form = new FormData()
    form.append('name', input.name)
    form.append('text', input.text)
    if (input.newCategoryLabel) form.append('new_category_label', input.newCategoryLabel)
    else if (input.categorySlug) form.append('category_slug', input.categorySlug)
    for (const file of input.files) form.append('files', file)
    xhr.send(form)
  })
}

export async function setTaughtSnagEnabled(id: string, enabled: boolean): Promise<void> {
  const res = await fetch(`/api/taught-snags/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  if (!res.ok) throw await errorFrom(res)
}

export async function deleteTaughtSnag(id: string): Promise<void> {
  const res = await fetch(`/api/taught-snags/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw await errorFrom(res)
}

export function taughtExampleUrl(id: string, n: number): string {
  return `/api/taught-snags/${encodeURIComponent(id)}/examples/${n}`
}
