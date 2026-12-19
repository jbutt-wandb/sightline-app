import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'

interface Props {
  title?: string
  onCancel: () => void
  children: ReactNode
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Overlay + card dialog. Escape or clicking the overlay cancels. Traps Tab focus while open. */
export default function Modal({ title, onCancel, children }: Props) {
  const cardRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  useEffect(() => {
    const previous = document.activeElement
    const card = cardRef.current
    if (card) {
      const focusables = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE))
      const preferred = focusables.find((el) => el.className.includes('cancel')) ?? focusables[0]
      preferred?.focus()
    }
    return () => {
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus()
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCancel()
        return
      }
      if (e.key !== 'Tab') return
      const card = cardRef.current
      if (!card) return
      const focusables = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE))
      if (focusables.length === 0) {
        e.preventDefault()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      const inside = active instanceof HTMLElement && card.contains(active)
      if (e.shiftKey) {
        if (!inside || active === first) {
          e.preventDefault()
          last.focus()
        }
      } else if (!inside || active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div
        ref={cardRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : 'Dialog'}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <h3 id={titleId} className="modal-title">
            {title}
          </h3>
        )}
        {children}
      </div>
    </div>
  )
}
