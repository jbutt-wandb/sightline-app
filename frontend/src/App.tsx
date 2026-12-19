import { useEffect, useRef, useState } from 'react'
import { listVideos } from './api'
import type { VideoInfo } from './api'
import AnalysisView from './components/AnalysisView'
import AppHeader from './components/AppHeader'
import Library from './components/Library'
import SnagTypes from './components/SnagTypes'

const SNAG_TYPES_HASH = '#snag-types'

function hashVideoId(): string | null {
  const match = window.location.hash.match(/^#v=(.+)$/)
  return match ? decodeURIComponent(match[1]) : null
}

function clearHash(replace: boolean) {
  const url = window.location.pathname + window.location.search
  if (replace) history.replaceState(null, '', url)
  else history.pushState(null, '', url)
}

export default function App() {
  const [selected, setSelected] = useState<VideoInfo | null>(null)
  const [showSnagTypes, setShowSnagTypes] = useState(window.location.hash === SNAG_TYPES_HASH)
  const selectedRef = useRef(selected)
  selectedRef.current = selected

  useEffect(() => {
    const sync = () => {
      if (window.location.hash === SNAG_TYPES_HASH) {
        setSelected(null)
        setShowSnagTypes(true)
        return
      }
      setShowSnagTypes(false)
      const id = hashVideoId()
      if (!id) {
        setSelected(null)
        return
      }
      if (selectedRef.current?.id === id) return
      listVideos()
        .then(({ videos }) => {
          if (hashVideoId() !== id) return
          const video = videos.find((v) => v.id === id)
          if (video) {
            setSelected(video)
          } else {
            clearHash(true)
            setSelected(null)
          }
        })
        .catch(() => {
          clearHash(true)
          setSelected(null)
        })
    }
    sync()
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])

  const select = (video: VideoInfo) => {
    setShowSnagTypes(false)
    setSelected(video)
    if (hashVideoId() !== video.id) window.location.hash = `v=${encodeURIComponent(video.id)}`
  }

  const back = () => {
    setSelected(null)
    setShowSnagTypes(false)
    if (window.location.hash) clearHash(false)
  }

  const openSnagTypes = () => {
    setSelected(null)
    setShowSnagTypes(true)
    if (window.location.hash !== SNAG_TYPES_HASH) window.location.hash = SNAG_TYPES_HASH
  }

  return (
    <div className="app-shell">
      {showSnagTypes ? (
        <SnagTypes onBack={back} />
      ) : selected ? (
        <>
          <AppHeader />
          <AnalysisView key={selected.id} video={selected} onBack={back} />
        </>
      ) : (
        <Library onSelect={select} onOpenSnagTypes={openSnagTypes} />
      )}
    </div>
  )
}
