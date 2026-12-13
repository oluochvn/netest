import { useEffect, useState } from 'react'
import './App.css'

type ConnectionEvent = {
  id: string
  disconnectedAt: string
  reconnectedAt: string | null
}

type HistoryEntry = {
  id: string
  kind: 'lost' | 'restored'
  timestamp: string
  duration: string | null
}

const STORAGE_KEY = 'linkwatch-events'
const CONNECTIVITY_CHECK_URL = 'https://connectivitycheck.gstatic.com/generate_204'
const CHECK_INTERVAL_MS = 1000
const CHECK_TIMEOUT_MS = 900

function readEvents(): ConnectionEvent[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (!stored) return []

    const parsed: unknown = JSON.parse(stored)
    if (!Array.isArray(parsed)) return []

    return parsed.filter(
      (event): event is ConnectionEvent =>
        typeof event === 'object' &&
        event !== null &&
        typeof event.id === 'string' &&
        typeof event.disconnectedAt === 'string' &&
        (typeof event.reconnectedAt === 'string' || event.reconnectedAt === null),
    )
  } catch (error) {
    console.error('Could not read saved connection history.', error)
    return []
  }
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(new Date(value))
}

function formatDuration(start: string, end: string) {
  const elapsed = Math.max(0, new Date(end).getTime() - new Date(start).getTime())
  const seconds = Math.floor(elapsed / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remainingSeconds = seconds % 60

  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${remainingSeconds}s`
  return `${remainingSeconds}s`
}

function App() {
  const [isOnline, setIsOnline] = useState(() => navigator.onLine)
  const [events, setEvents] = useState<ConnectionEvent[]>(readEvents)
  const [now, setNow] = useState(() => Date.now())
  const [monitoringSince] = useState(() => new Date().toISOString())

  useEffect(() => {
    let checking = false
    let disposed = false
    let networkEventVersion = 0
    let activeController: AbortController | null = null

    const recordDisconnect = () => {
      const timestamp = new Date().toISOString()
      setIsOnline(false)
      setEvents((current) => {
        if (current.some((event) => event.reconnectedAt === null)) return current
        return [{ id: `${Date.now()}`, disconnectedAt: timestamp, reconnectedAt: null }, ...current]
      })
    }

    const recordReconnect = () => {
      const timestamp = new Date().toISOString()
      setIsOnline(true)
      setEvents((current) => {
        const activeIndex = current.findIndex((event) => event.reconnectedAt === null)
        if (activeIndex === -1) return current
        return current.map((event, index) =>
          index === activeIndex ? { ...event, reconnectedAt: timestamp } : event,
        )
      })
    }

    const checkConnectivity = async () => {
      if (checking || disposed) return

      checking = true
      const currentNetworkEventVersion = networkEventVersion
      const controller = new AbortController()
      activeController = controller
      const timeout = window.setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)

      try {
        await fetch(CONNECTIVITY_CHECK_URL, {
          cache: 'no-store',
          mode: 'no-cors',
          signal: controller.signal,
        })
        if (!disposed && currentNetworkEventVersion === networkEventVersion) {
          recordReconnect()
        }
      } catch {
        if (!disposed && currentNetworkEventVersion === networkEventVersion) {
          recordDisconnect()
        }
      } finally {
        window.clearTimeout(timeout)
        if (activeController === controller) activeController = null
        checking = false
        if (!disposed && currentNetworkEventVersion !== networkEventVersion && navigator.onLine) {
          void checkConnectivity()
        }
      }
    }

    const handleOffline = () => {
      networkEventVersion += 1
      activeController?.abort()
      recordDisconnect()
    }

    const handleOnline = () => {
      networkEventVersion += 1
      void checkConnectivity()
    }

    void checkConnectivity()
    window.addEventListener('offline', handleOffline)
    window.addEventListener('online', handleOnline)
    const probe = window.setInterval(() => void checkConnectivity(), CHECK_INTERVAL_MS)
    const clock = window.setInterval(() => setNow(Date.now()), 1000)

    return () => {
      disposed = true
      activeController?.abort()
      window.removeEventListener('offline', handleOffline)
      window.removeEventListener('online', handleOnline)
      window.clearInterval(probe)
      window.clearInterval(clock)
    }
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(events))
    } catch (error) {
      console.error('Could not save connection history.', error)
    }
  }, [events])

  const activeEvent = events.find((event) => event.reconnectedAt === null)
  const historyEntries = events
    .flatMap<HistoryEntry>((event) => {
      const entries: HistoryEntry[] = [{
        id: `${event.id}-lost`,
        kind: 'lost',
        timestamp: event.disconnectedAt,
        duration: event.reconnectedAt
          ? null
          : formatDuration(event.disconnectedAt, new Date(now).toISOString()),
      }]

      if (event.reconnectedAt) {
        entries.push({
          id: `${event.id}-restored`,
          kind: 'restored',
          timestamp: event.reconnectedAt,
          duration: formatDuration(event.disconnectedAt, event.reconnectedAt),
        })
      }

      return entries
    })
    .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))

  function clearHistory() {
    setEvents((current) => current.filter((event) => event.reconnectedAt === null))
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Linkwatch home">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M8.5 15.5 6.8 17.2a3.1 3.1 0 0 1-4.4-4.4l4-4a3.1 3.1 0 0 1 4.4 0" />
              <path d="m15.5 8.5 1.7-1.7a3.1 3.1 0 0 1 4.4 4.4l-4 4a3.1 3.1 0 0 1-4.4 0" />
              <path d="m8 16 8-8" />
            </svg>
          </span>
          <span>linkwatch</span>
        </a>
        <span className="monitoring-label"><span className="pulse-dot" /> LIVE MONITORING</span>
      </header>

      <section className="page-content">
        <div className="intro">
          <div className="eyebrow"><span /> CONNECTION MONITOR</div>
          <h1>Know when your<br /><span>connection drops.</span></h1>
          <p>A live internet check every second captures interruptions and when your connection returns.</p>
        </div>

        <section className={`status-card ${isOnline ? 'is-online' : 'is-offline'}`} aria-live="polite">
          <div className="status-icon" aria-hidden="true">
            {isOnline ? (
              <svg viewBox="0 0 24 24" fill="none"><path d="M5 12.5 9.2 17 19 7" /></svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="none"><path d="m7 7 10 10M17 7 7 17" /></svg>
            )}
          </div>
          <div className="status-copy">
            <span className="status-kicker">{isOnline ? 'ALL CLEAR' : 'CONNECTION LOST'}</span>
            <h2>{isOnline ? 'You’re connected' : 'You’re offline'}</h2>
            <p>{isOnline ? 'We’re keeping an eye on your connection.' : 'We’ll log the moment you’re back.'}</p>
          </div>
          <div className="status-since">
            <span>{isOnline ? 'MONITORING SINCE' : 'DISCONNECTED FOR'}</span>
            <strong>
              {isOnline
                ? formatTime(monitoringSince)
                : activeEvent
                  ? formatDuration(activeEvent.disconnectedAt, new Date(now).toISOString())
                  : '—'}
            </strong>
          </div>
        </section>

        <div className="history-heading">
          <div>
            <h2>Connection history</h2>
            <p>Disconnects and restorations are listed separately.</p>
          </div>
          {events.length > 0 && (
            <button type="button" className="clear-button" onClick={clearHistory}>Clear history</button>
          )}
        </div>

        {events.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none"><path d="M4 12h4l2.2-6 3.6 12 2.2-6H20" /></svg>
            </span>
            <strong>No interruptions recorded</strong>
            <p>Disconnects will show up here with their start and return times.</p>
          </div>
        ) : (
          <div className="event-list">
            {historyEntries.map((entry) => (
              <article className="event-row" key={entry.id}>
                <span className={`event-marker ${entry.kind === 'restored' ? 'resolved' : 'active'}`} aria-hidden="true">
                  {entry.kind === 'restored' ? '✓' : '!'}
                </span>
                <div className="event-main">
                  <strong>{entry.kind === 'restored' ? 'Connection restored' : 'Connection lost'}</strong>
                  <span>{formatTime(entry.timestamp)}</span>
                </div>
                <div className="event-duration">
                  <span>{entry.kind === 'restored' ? 'OFFLINE FOR' : entry.duration ? 'DURATION' : 'OUTAGE START'}</span>
                  {entry.duration && <strong>{entry.duration}</strong>}
                </div>
              </article>
            ))}
          </div>
        )}

        <aside className="info-note">
          <span aria-hidden="true">i</span>
          <p><strong>About this monitor</strong> — A check is sent every second to confirm internet access over any available connection (Wi-Fi or Ethernet). Browsers don’t expose adapter-specific status, and background tabs may be throttled. Keep this page open for the fastest updates.</p>
        </aside>
      </section>
      <footer className="footer"><span>LINKWATCH</span><span>Monitoring runs in this browser tab</span></footer>
    </main>
  )
}

export default App
