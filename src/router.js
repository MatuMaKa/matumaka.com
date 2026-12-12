import { useEffect, useState } from 'react'

// Minimal client-side routing: the site is a static SPA on Vercel (see vercel.json),
// so every URL is served index.html and the path is read here.
export function usePathname() {
  const [path, setPath] = useState(() => window.location.pathname)
  useEffect(() => {
    const update = () => setPath(window.location.pathname)
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  return path
}

export function navigate(to) {
  const current = window.location.pathname + window.location.search + window.location.hash
  if (to === current) return
  history.pushState({}, '', to)
  window.dispatchEvent(new PopStateEvent('popstate'))
  window.scrollTo(0, 0)
}

// Click handler that keeps internal links client-side without losing ctrl/cmd-click.
export function internalLink(to) {
  return event => {
    if (event.defaultPrevented || event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(to)
  }
}

export function normalizePath(pathname) {
  const trimmed = pathname.replace(/\/+$/, '')
  return trimmed || '/'
}
