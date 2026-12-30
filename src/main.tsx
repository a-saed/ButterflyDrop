import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './styles/animations.css'
import './styles/butterfly-animations.css'
import './styles/canvas.css'
import App from './App.tsx'
import { whenReloadSafe } from './sync/ui/reloadGuard'

// Set dark mode as default
if (!document.documentElement.classList.contains('dark') && !localStorage.getItem('theme')) {
  document.documentElement.classList.add('dark')
}

// One-shot cleanup of the removed BDP v1 database.
try {
  if (!localStorage.getItem('bdp-v1-cleared')) {
    indexedDB.deleteDatabase('bdp-v1')
    localStorage.setItem('bdp-v1-cleared', '1')
  }
} catch {
  // Storage unavailable — nothing to clean.
}

// ─── Service worker: actually pick up new builds ─────────────────────────────
// The generated sw.js uses skipWaiting + clientsClaim, so a new worker takes
// control as soon as it is fetched — but the page keeps executing the bundle it
// booted with, so a device can keep running a weeks-old build indefinitely.
// An installed iOS PWA is also unreliable about re-checking sw.js on relaunch.
// So: poll for updates, and reload once a new worker takes over.
if ('serviceWorker' in navigator) {
  const UPDATE_CHECK_MS = 60_000

  // True only when this page loaded under an existing worker. The first-ever
  // activation also fires controllerchange, and there is nothing stale to
  // replace then.
  const hadController = Boolean(navigator.serviceWorker.controller)
  let reloading = false

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return
    reloading = true
    // Not in the middle of pairing a device — that would lose the code or the handshake.
    whenReloadSafe(() => window.location.reload())
  })

  navigator.serviceWorker.ready
    .then((registration) => {
      setInterval(() => void registration.update(), UPDATE_CHECK_MS)
    })
    .catch(() => {
      // No registration (unsupported or blocked) — nothing to keep fresh.
    })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
