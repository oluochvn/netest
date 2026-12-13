import { useEffect, useRef, useState } from 'react'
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

type SignalSample = {
  elapsedMs: number
  value: number
}

type PingTestResult =
  | { state: 'idle' | 'failed' }
  | {
      state: 'running'
      completed: number
      total: number
      latestLatency: number | null
      median: number | null
      responses: number
      samples: SignalSample[]
    }
  | { state: 'success'; latency: number; responses: number; total: number; samples: SignalSample[] }

type SpeedTestResult =
  | { state: 'idle' | 'failed' }
  | {
      state: 'running'
      phase: 'download' | 'upload'
      downloadMbps: number | null
      uploadMbps: number | null
      downloadSamples: SignalSample[]
      uploadSamples: SignalSample[]
    }
  | {
      state: 'success'
      downloadMbps: number
      uploadMbps: number
      downloadSamples: SignalSample[]
      uploadSamples: SignalSample[]
    }

const STORAGE_KEY = 'linkwatch-events'
const SPEED_TEST_URL = 'https://speed.cloudflare.com'
const CONNECTIVITY_CHECK_URL = `${SPEED_TEST_URL}/__down?bytes=0`
const CHECK_INTERVAL_MS = 1000
const CHECK_TIMEOUT_MS = 900
const PING_TEST_DURATION_MS = 10000
const PING_SAMPLE_INTERVAL_MS = 1000
const PING_SAMPLE_COUNT = Math.ceil(PING_TEST_DURATION_MS / PING_SAMPLE_INTERVAL_MS)
const SPEED_PHASE_TIMEOUT_MS = 10000
const DOWNLOAD_TEST_BYTES = 100_000_000
const UPLOAD_TEST_BYTES = 50_000_000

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

function megabitsPerSecond(bytes: number, elapsedMs: number) {
  return (bytes * 8) / (Math.max(elapsedMs, 1) * 1000)
}

function medianOf(samples: number[]) {
  const sorted = [...samples].sort((left, right) => left - right)
  const midpoint = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[midpoint - 1] + sorted[midpoint]) / 2
    : sorted[midpoint]
}

async function measurePingSample(testSignal: AbortSignal): Promise<number | null> {
  const controller = new AbortController()
  const abortFromTest = () => controller.abort()
  if (testSignal.aborted) controller.abort()
  else testSignal.addEventListener('abort', abortFromTest, { once: true })
  const timeout = window.setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
  const startedAt = performance.now()

  try {
    const response = await fetch(`${CONNECTIVITY_CHECK_URL}&t=${Date.now()}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) return null
    return performance.now() - startedAt
  } catch {
    return null
  } finally {
    window.clearTimeout(timeout)
    testSignal.removeEventListener('abort', abortFromTest)
  }
}

function waitForInterval(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }

    const finish = () => {
      window.clearTimeout(timeout)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timeout = window.setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

async function measureDownloadSpeed(
  testSignal: AbortSignal,
  onRate: (rate: number, elapsedMs: number) => void,
): Promise<number> {
  const controller = new AbortController()
  const abortFromTest = () => controller.abort()
  if (testSignal.aborted) controller.abort()
  else testSignal.addEventListener('abort', abortFromTest, { once: true })
  const timeout = window.setTimeout(() => controller.abort(), SPEED_PHASE_TIMEOUT_MS)
  const startedAt = performance.now()
  let bytesReceived = 0
  let lastReportedAt = startedAt

  try {
    const response = await fetch(`${SPEED_TEST_URL}/__down?bytes=${DOWNLOAD_TEST_BYTES}&t=${Date.now()}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`Download test returned HTTP ${response.status}.`)
    if (!response.body) throw new Error('Download test response could not be streamed.')

    const reader = response.body.getReader()
    while (true) {
      try {
        const { done, value } = await reader.read()
        if (done) break
        bytesReceived += value.byteLength
        const now = performance.now()
        if (now - lastReportedAt >= 250) {
          onRate(megabitsPerSecond(bytesReceived, now - startedAt), now - startedAt)
          lastReportedAt = now
        }
      } catch (error) {
        if (!controller.signal.aborted) throw error
        break
      }
    }

    const elapsedMs = performance.now() - startedAt
    if (bytesReceived === 0) throw new Error('Download test returned no data.')
    const finalRate = megabitsPerSecond(bytesReceived, elapsedMs)
    onRate(finalRate, elapsedMs)
    return finalRate
  } finally {
    window.clearTimeout(timeout)
    testSignal.removeEventListener('abort', abortFromTest)
  }
}

function measureUploadSpeed(
  testSignal: AbortSignal,
  onRate: (rate: number, elapsedMs: number) => void,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    const startedAt = performance.now()
    let bytesSent = 0
    let lastReportedAt = startedAt
    let settled = false

    const abortRequest = () => request.abort()
    const cleanup = () => testSignal.removeEventListener('abort', abortRequest)
    const succeed = (rate: number) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(rate)
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    if (testSignal.aborted) {
      fail(new Error('Upload test was stopped.'))
      return
    }
    testSignal.addEventListener('abort', abortRequest, { once: true })

    request.open('POST', `${SPEED_TEST_URL}/__up`)
    request.timeout = SPEED_PHASE_TIMEOUT_MS
    request.upload.addEventListener('progress', (event) => {
      bytesSent = Math.min(event.loaded, UPLOAD_TEST_BYTES)
      const now = performance.now()
      if (now - lastReportedAt >= 250) {
        onRate(megabitsPerSecond(bytesSent, now - startedAt), now - startedAt)
        lastReportedAt = now
      }
    })
    request.addEventListener('load', () => {
      if (request.status < 200 || request.status >= 300) {
        fail(new Error(`Upload test returned HTTP ${request.status}.`))
        return
      }
      const elapsedMs = performance.now() - startedAt
      const finalRate = megabitsPerSecond(UPLOAD_TEST_BYTES, elapsedMs)
      onRate(finalRate, elapsedMs)
      succeed(finalRate)
    })
    request.addEventListener('timeout', () => {
      if (bytesSent === 0) {
        fail(new Error('Upload test timed out before sending data.'))
        return
      }
      const elapsedMs = performance.now() - startedAt
      const finalRate = megabitsPerSecond(bytesSent, elapsedMs)
      onRate(finalRate, elapsedMs)
      succeed(finalRate)
    })
    request.addEventListener('abort', () => fail(new Error('Upload test was stopped.')))
    request.addEventListener('error', () => fail(new Error('Upload test request failed.')))
    try {
      request.send(new Blob([new Uint8Array(UPLOAD_TEST_BYTES)], { type: 'text/plain' }))
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Upload test request failed.'))
    }
  })
}

function LiveWaveform({ samples, durationMs }: { samples: SignalSample[]; durationMs: number }) {
  if (samples.length === 0) return null

  const values = samples.map((sample) => sample.value)
  const minimum = Math.min(...values)
  const maximum = Math.max(...values)
  const spread = maximum - minimum
  const coordinates = samples.map((sample) => ({
    x: Math.max(0, Math.min(300, (sample.elapsedMs / Math.max(durationMs, 1)) * 300)),
    y: spread === 0 ? 16 : 29 - ((sample.value - minimum) / spread) * 26,
  }))
  const firstPoint = coordinates[0]
  const path = [
    `M0 ${firstPoint.y.toFixed(1)}`,
    ...coordinates.map((point) => `L${point.x.toFixed(1)} ${point.y.toFixed(1)}`),
  ].join(' ')
  const lastPoint = coordinates[coordinates.length - 1]

  return (
    <svg className="live-waveform" viewBox="0 0 300 32" aria-hidden="true">
      <path className="live-wave-line" d={path} />
      <circle className="live-wave-head" cx={lastPoint.x} cy={lastPoint.y} r="2.2" />
    </svg>
  )
}

function App() {
  const [isOnline, setIsOnline] = useState(() => navigator.onLine)
  const [events, setEvents] = useState<ConnectionEvent[]>(readEvents)
  const [now, setNow] = useState(() => Date.now())
  const [monitoringSince] = useState(() => new Date().toISOString())
  const [pingTestResult, setPingTestResult] = useState<PingTestResult>({ state: 'idle' })
  const [speedTestResult, setSpeedTestResult] = useState<SpeedTestResult>({ state: 'idle' })
  const pingTestController = useRef<AbortController | null>(null)
  const speedTestController = useRef<AbortController | null>(null)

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
        const response = await fetch(CONNECTIVITY_CHECK_URL, {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`Connectivity check returned HTTP ${response.status}.`)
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

  async function runPingTest() {
    const controller = new AbortController()
    pingTestController.current = controller
    setPingTestResult({
      state: 'running',
      completed: 0,
      total: PING_SAMPLE_COUNT,
      latestLatency: null,
      median: null,
      responses: 0,
      samples: [],
    })
    const startedAt = performance.now()
    const samples: SignalSample[] = []

    try {
      for (let index = 0; index < PING_SAMPLE_COUNT; index += 1) {
        if (controller.signal.aborted) return
        const sampleStartedAt = performance.now()
        const sample = await measurePingSample(controller.signal)
        if (controller.signal.aborted) return

        const elapsedMs = performance.now() - startedAt
        if (sample !== null) samples.push({ elapsedMs, value: sample })
        setPingTestResult({
          state: 'running',
          completed: index + 1,
          total: PING_SAMPLE_COUNT,
          latestLatency: sample,
          median: samples.length ? medianOf(samples.map((point) => point.value)) : null,
          responses: samples.length,
          samples: [...samples],
        })

        const remainingInterval = PING_SAMPLE_INTERVAL_MS - (performance.now() - sampleStartedAt)
        if (remainingInterval > 0) {
          await waitForInterval(remainingInterval, controller.signal)
        }
      }

      if (samples.length === 0) {
        setPingTestResult({ state: 'failed' })
        return
      }

      setPingTestResult({
        state: 'success',
        latency: Math.round(medianOf(samples.map((point) => point.value))),
        responses: samples.length,
        total: PING_SAMPLE_COUNT,
        samples,
      })
    } finally {
      if (pingTestController.current === controller) pingTestController.current = null
    }
  }

  function stopPingTest() {
    pingTestController.current?.abort()
    setPingTestResult({ state: 'idle' })
  }

  async function runSpeedTest() {
    const controller = new AbortController()
    speedTestController.current = controller
    const downloadSamples: SignalSample[] = []
    const uploadSamples: SignalSample[] = []
    setSpeedTestResult({
      state: 'running',
      phase: 'download',
      downloadMbps: null,
      uploadMbps: null,
      downloadSamples: [],
      uploadSamples: [],
    })
    try {
      const downloadMbps = await measureDownloadSpeed(controller.signal, (rate, elapsedMs) => {
        downloadSamples.push({ elapsedMs, value: rate })
        setSpeedTestResult((current) =>
          current.state === 'running'
            ? { ...current, downloadMbps: rate, downloadSamples: [...downloadSamples] }
            : current,
        )
      })
      if (controller.signal.aborted) return
      setSpeedTestResult({
        state: 'running',
        phase: 'upload',
        downloadMbps,
        uploadMbps: null,
        downloadSamples: [...downloadSamples],
        uploadSamples: [],
      })
      const uploadMbps = await measureUploadSpeed(controller.signal, (rate, elapsedMs) => {
        uploadSamples.push({ elapsedMs, value: rate })
        setSpeedTestResult((current) =>
          current.state === 'running'
            ? { ...current, uploadMbps: rate, uploadSamples: [...uploadSamples] }
            : current,
        )
      })
      if (controller.signal.aborted) return
      setSpeedTestResult({
        state: 'success',
        downloadMbps: Number(downloadMbps.toFixed(1)),
        uploadMbps: Number(uploadMbps.toFixed(1)),
        downloadSamples,
        uploadSamples,
      })
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error('Speed test failed.', error)
        setSpeedTestResult({ state: 'failed' })
      }
    } finally {
      if (speedTestController.current === controller) speedTestController.current = null
    }
  }

  function stopSpeedTest() {
    speedTestController.current?.abort()
    setSpeedTestResult({ state: 'idle' })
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
      </header>

      <section className="page-content">
        <div className="intro">
          <h1>Network status</h1>
          <p className="intro-description">Checking your internet connection every second. History stays on this device.</p>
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
          <div className="history-actions">
            <span className="history-count">{historyEntries.length} {historyEntries.length === 1 ? 'event' : 'events'}</span>
            {events.length > 0 && (
              <button type="button" className="clear-button" onClick={clearHistory}>Clear history</button>
            )}
          </div>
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
          <div className="event-table-wrap">
            <table className="event-table">
              <thead>
                <tr>
                  <th scope="col">EVENT</th>
                  <th scope="col">TIME</th>
                  <th scope="col">DURATION</th>
                </tr>
              </thead>
              <tbody>
                {historyEntries.map((entry) => (
                  <tr className={`event-row event-${entry.kind}`} key={entry.id}>
                    <td>
                      <span className="event-title">
                        <span className={`event-marker ${entry.kind === 'restored' ? 'resolved' : 'active'}`} aria-hidden="true">
                          {entry.kind === 'restored' ? '✓' : '!'}
                        </span>
                        <span>{entry.kind === 'restored' ? 'Connection restored' : 'Connection lost'}</span>
                      </span>
                    </td>
                    <td><time dateTime={entry.timestamp}>{formatTime(entry.timestamp)}</time></td>
                    <td className="event-duration">{entry.duration ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="ping-test" aria-live="polite">
          <div className="ping-test-copy">
            <strong>Ping latency</strong>
            <span>{PING_TEST_DURATION_MS / 1000}-second HTTP probe median · not ICMP</span>
          </div>
          <div className="ping-test-action">
            {pingTestResult.state === 'success' && (
              <span className="ping-result">
                <strong>{pingTestResult.latency} ms</strong>
                <span>{pingTestResult.responses}/{pingTestResult.total} probes replied</span>
              </span>
            )}
            {pingTestResult.state === 'failed' && (
              <span className="ping-result ping-failed">No response</span>
            )}
            <button
              type="button"
              className="ping-button"
              onClick={pingTestResult.state === 'running' ? stopPingTest : runPingTest}
              disabled={speedTestResult.state === 'running'}
            >
              {pingTestResult.state === 'running'
                ? 'Stop ping test'
                : 'Run ping test'}
            </button>
          </div>
          {pingTestResult.state === 'running' && (
            <div className="ping-test-live">
              <div>
                <span>LAST SAMPLE</span>
                <strong className="ping-sample-value" key={pingTestResult.completed}>
                  {pingTestResult.completed === 0
                    ? 'Waiting…'
                    : pingTestResult.latestLatency === null
                      ? 'No response'
                      : `${Math.round(pingTestResult.latestLatency)} ms`}
                </strong>
              </div>
              <div>
                <span>MEDIAN SO FAR</span>
                <strong>
                  {pingTestResult.median === null
                    ? '—'
                    : `${Math.round(pingTestResult.median)} ms`}
                </strong>
              </div>
              <div className="ping-test-progress">
                <LiveWaveform
                  samples={pingTestResult.samples}
                  durationMs={PING_TEST_DURATION_MS}
                />
                <small>{pingTestResult.responses}/{pingTestResult.total} replies</small>
              </div>
            </div>
          )}
          {pingTestResult.state === 'success' && (
            <div className="ping-test-final-wave">
              <LiveWaveform
                samples={pingTestResult.samples}
                durationMs={pingTestResult.samples[pingTestResult.samples.length - 1]?.elapsedMs ?? 1}
              />
            </div>
          )}
        </div>

        <section className="speed-test" aria-live="polite">
          <div className="speed-test-heading">
            <div className="speed-test-copy">
              <h2>Speed test</h2>
              <p>Up to 20 sec · max 100 MB down / 50 MB up</p>
            </div>
            <button
              type="button"
              className="speed-test-button"
              onClick={speedTestResult.state === 'running' ? stopSpeedTest : runSpeedTest}
              disabled={pingTestResult.state === 'running'}
            >
              {speedTestResult.state === 'running'
                ? 'Stop test'
                : 'Run speed test'}
            </button>
          </div>
          {speedTestResult.state === 'success' && (
            <div className="speed-test-results">
              <div>
                <span>DOWNLOAD</span>
                <strong>{speedTestResult.downloadMbps}<small>Mbps</small></strong>
                <LiveWaveform
                  samples={speedTestResult.downloadSamples}
                  durationMs={speedTestResult.downloadSamples[speedTestResult.downloadSamples.length - 1]?.elapsedMs ?? 1}
                />
              </div>
              <div>
                <span>UPLOAD</span>
                <strong>{speedTestResult.uploadMbps}<small>Mbps</small></strong>
                <LiveWaveform
                  samples={speedTestResult.uploadSamples}
                  durationMs={speedTestResult.uploadSamples[speedTestResult.uploadSamples.length - 1]?.elapsedMs ?? 1}
                />
              </div>
            </div>
          )}
          {speedTestResult.state === 'running' && (
            <div className="speed-test-live">
              <div>
                <span>DOWNLOAD</span>
                <strong>
                  {speedTestResult.downloadMbps === null
                    ? '—'
                    : `${speedTestResult.downloadMbps.toFixed(1)} Mbps`}
                </strong>
              </div>
              <div>
                <span>UPLOAD</span>
                <strong>
                  {speedTestResult.uploadMbps === null
                    ? '—'
                    : `${speedTestResult.uploadMbps.toFixed(1)} Mbps`}
                </strong>
              </div>
              <div className="speed-test-wave">
                <LiveWaveform
                  samples={speedTestResult.phase === 'download'
                    ? speedTestResult.downloadSamples
                    : speedTestResult.uploadSamples}
                  durationMs={SPEED_PHASE_TIMEOUT_MS}
                />
              </div>
            </div>
          )}
          {speedTestResult.state === 'failed' && (
            <p className="speed-test-error">The speed test couldn’t finish. Check your connection and try again.</p>
          )}
        </section>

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
