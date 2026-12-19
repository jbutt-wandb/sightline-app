export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="5" stroke="var(--accent)" strokeWidth="2" />
      <circle cx="12" cy="12" r="3.5" fill="var(--accent)" />
    </svg>
  )
}

export default function AppHeader() {
  return (
    <header className="app-banner">
      <Logo />
      <span className="app-wordmark">Sightline</span>
      <span className="app-tagline">Property snagging analysis</span>
    </header>
  )
}
