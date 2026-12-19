import { useEffect, useMemo, useState } from 'react'
import { listCategories } from './api'
import type { CategoryInfo } from './api'

/** Fallback so the UI renders even if the categories fetch fails. */
export const BUILTIN_CATEGORIES: CategoryInfo[] = [
  { slug: 'paint_defect', label: 'Paint defect', builtin: true },
  { slug: 'wall_damage', label: 'Wall damage', builtin: true },
  { slug: 'lighting', label: 'Lighting', builtin: true },
  { slug: 'fixture_damage', label: 'Fixture damage', builtin: true },
  { slug: 'flooring', label: 'Flooring', builtin: true },
  { slug: 'joinery', label: 'Joinery', builtin: true },
  { slug: 'plumbing', label: 'Plumbing', builtin: true },
  { slug: 'windows_doors', label: 'Windows & doors', builtin: true },
  { slug: 'cleanliness', label: 'Cleanliness', builtin: true },
  { slug: 'other', label: 'Other', builtin: true },
]

let cached: CategoryInfo[] | null = null
let inflight: Promise<CategoryInfo[]> | null = null
const subscribers = new Set<(cats: CategoryInfo[]) => void>()

function fetchCategories(): Promise<CategoryInfo[]> {
  if (cached) return Promise.resolve(cached)
  inflight ??= listCategories()
    .then((cats) => {
      cached = cats.length > 0 ? cats : BUILTIN_CATEGORIES
      return cached
    })
    .catch(() => {
      inflight = null // allow a retry on the next mount
      return BUILTIN_CATEGORIES
    })
  return inflight
}

/** Refetch and push fresh categories to every mounted useCategories() (e.g. after teaching one). */
export function invalidateCategories(): void {
  cached = null
  inflight = null
  void fetchCategories().then((cats) => {
    for (const notify of subscribers) notify(cats)
  })
}

export function useCategories(): {
  categories: CategoryInfo[]
  labels: Record<string, string>
} {
  const [categories, setCategories] = useState<CategoryInfo[]>(cached ?? BUILTIN_CATEGORIES)
  useEffect(() => {
    subscribers.add(setCategories)
    void fetchCategories().then((cats) => {
      if (subscribers.has(setCategories)) setCategories(cats)
    })
    return () => {
      subscribers.delete(setCategories)
    }
  }, [])
  const labels = useMemo(
    () => Object.fromEntries(categories.map((c) => [c.slug, c.label])),
    [categories],
  )
  return { categories, labels }
}
