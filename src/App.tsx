import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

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

type SpeedTestResult =
  | { state: 'idle' | 'failed' }
  | {
      state: 'running'
      phase: 'idle' | 'download' | 'upload'
      downloadMbps: number | null
      uploadMbps: number | null
      idleLatencyMs: number | null
      loadedLatencyMs: number | null
      downloadSamples: SignalSample[]
      uploadSamples: SignalSample[]
    }
  | {
      state: 'success'
      downloadMbps: number
      uploadMbps: number
      idleLatencyMs: number | null
      loadedLatencyMs: number | null
      downloadSamples: SignalSample[]
      uploadSamples: SignalSample[]
    }

const STORAGE_KEY = 'linkwatch-events'
const SPEED_TEST_URL = 'https://speed.cloudflare.com'
const CONNECTIVITY_CHECK_URL = `${SPEED_TEST_URL}/__down?bytes=0`
const CHECK_INTERVAL_MS = 3000
const CHECK_TIMEOUT_MS = 900
const DISCONNECT_CONFIRMATION_MS = 3000
const PING_SAMPLE_INTERVAL_MS = 1000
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

const LATENCY_ENDPOINTS = [
  { name: 'Google', url: 'https://www.gstatic.com/generate_204' },
  { name: 'Microsoft', url: 'https://edge-http.microsoft.com/captiveportal/generate_204' },
  { name: 'Mozilla', url: 'https://detectportal.firefox.com/success.txt' },
  { name: 'Cloudflare', url: 'https://cp.cloudflare.com/generate_204' },
]

async function measureEndpointSample(
  endpointUrl: string,
  testSignal: AbortSignal,
): Promise<number | null> {
  const controller = new AbortController()
  const abortFromTest = () => controller.abort()
  if (testSignal.aborted) controller.abort()
  else testSignal.addEventListener('abort', abortFromTest, { once: true })
  const timeout = window.setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
  const startedAt = performance.now()

  try {
    // no-cors allows timing simple public connectivity checks without requiring
    // each provider to expose response headers to this website.
    await fetch(`${endpointUrl}${endpointUrl.includes('?') ? '&' : '?'}t=${Date.now()}`, {
      method: 'GET',
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    })
    return performance.now() - startedAt
  } catch {
    return null
  } finally {
    window.clearTimeout(timeout)
    testSignal.removeEventListener('abort', abortFromTest)
  }
}

async function measurePingSample(testSignal: AbortSignal): Promise<number | null> {
  if (testSignal.aborted) return null

  // Probe providers concurrently and use the quickest successful edge. This
  // avoids making one distant provider determine the displayed idle latency.
  const results = await Promise.all(
    LATENCY_ENDPOINTS.map((endpoint) => measureEndpointSample(endpoint.url, testSignal)),
  )
  const successful = results.filter((value): value is number => value !== null)
  return successful.length ? Math.min(...successful) : null
}

const IDLE_LATENCY_SAMPLES = 10
const IDLE_LATENCY_INTERVAL_MS = 250

async function measureIdleLatency(
  signal: AbortSignal,
  onSample: (latency: number) => void,
): Promise<number | null> {
  const samples: number[] = []

  for (let i = 0; i < IDLE_LATENCY_SAMPLES; i++) {
    if (signal.aborted) return null

    const latency = await measurePingSample(signal)
    if (signal.aborted) return null

    if (latency !== null) {
      samples.push(latency)
      onSample(medianOf(samples))
    }

    if (i < IDLE_LATENCY_SAMPLES - 1) {
      await waitForInterval(IDLE_LATENCY_INTERVAL_MS, signal)
    }
  }

  return samples.length > 0 ? medianOf(samples) : null
}

async function sampleLatencyDuringLoad(
  testSignal: AbortSignal,
  onSample: (sample: SignalSample) => void,
): Promise<void> {
  const startedAt = performance.now()

  while (!testSignal.aborted) {
    const sampleStartedAt = performance.now()
    const latency = await measurePingSample(testSignal)
    if (testSignal.aborted) return
    if (latency !== null) {
      onSample({ elapsedMs: performance.now() - startedAt, value: latency })
    }

    const remainingInterval = PING_SAMPLE_INTERVAL_MS - (performance.now() - sampleStartedAt)
    if (remainingInterval > 0) await waitForInterval(remainingInterval, testSignal)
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
    <svg viewBox="0 0 300 32" className="h-8 w-full text-stone-400" aria-hidden="true">
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx={lastPoint.x} cy={lastPoint.y} r="2.2" fill="currentColor" />
    </svg>
  )
}

const GAUGE_SCALES = [10, 25, 50, 100, 250, 500, 1000]

// A bare speedometer: one arc, one needle. The scale steps up as speed grows.
function Speedometer({ value }: { value: number | null }) {
  const max = GAUGE_SCALES.find((step) => (value ?? 0) <= step) ?? GAUGE_SCALES[GAUGE_SCALES.length - 1]
  const fraction = Math.min(Math.max((value ?? 0) / max, 0), 1)
  const angle = -90 + fraction * 180

  return (
    <svg viewBox="0 0 120 72" className="h-12 w-20 shrink-0 text-stone-900" aria-hidden="true">
      <path d="M10 60 A50 50 0 0 1 110 60" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" strokeLinecap="round" />
      <line
        x1="60"
        y1="60"
        x2="60"
        y2="20"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        className="transition-transform duration-300 ease-out motion-reduce:transition-none"
        style={{ transform: `rotate(${angle}deg)`, transformOrigin: '60px 60px' }}
      />
      <circle cx="60" cy="60" r="3" fill="currentColor" />
      <text x="10" y="70" textAnchor="middle" fontSize="8" fill="currentColor" fillOpacity="0.5">0</text>
      <text x="110" y="70" textAnchor="middle" fontSize="8" fill="currentColor" fillOpacity="0.5">{max}</text>
    </svg>
  )
}

function Stat({
  label,
  value,
  unit,
  children,
}: {
  label: string
  value: string
  unit: string
  children?: ReactNode
}) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-stone-500">{label}</dt>
      <dd className="mt-1 text-3xl font-light tabular-nums tracking-tight text-stone-900">
        {value}
        {value !== '—' && <span className="ml-1 text-sm font-normal text-stone-500">{unit}</span>}
      </dd>
      {children && <div className="mt-2">{children}</div>}
    </div>
  )
}

function App() {
  const [isOnline, setIsOnline] = useState(() => navigator.onLine)
  const [events, setEvents] = useState<ConnectionEvent[]>(readEvents)
  const [now, setNow] = useState(() => Date.now())
  const [monitoringSince] = useState(() => new Date().toISOString())
  const [speedTestResult, setSpeedTestResult] = useState<SpeedTestResult>({ state: 'idle' })
  const speedTestController = useRef<AbortController | null>(null)

  useEffect(() => {
    let checking = false
    let disposed = false
    let networkEventVersion = 0
    let activeController: AbortController | null = null
    let disconnectConfirmationTimer: number | null = null
    let finalConfirmationController: AbortController | null = null

    const cancelPendingDisconnect = () => {
      if (disconnectConfirmationTimer !== null) {
        window.clearTimeout(disconnectConfirmationTimer)
        disconnectConfirmationTimer = null
      }
      if (finalConfirmationController !== null) {
        finalConfirmationController.abort()
        finalConfirmationController = null
      }
    }

    const recordDisconnect = () => {
      const timestamp = new Date().toISOString()
      setIsOnline(false)
      setEvents((current) => {
        if (current.some((event) => event.reconnectedAt === null)) return current
        return [{ id: `${Date.now()}`, disconnectedAt: timestamp, reconnectedAt: null }, ...current]
      })
    }

    const recordReconnect = () => {
      cancelPendingDisconnect()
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

    const confirmDisconnect = async () => {
      if (disposed) return
      disconnectConfirmationTimer = null

      const controller = new AbortController()
      const confirmationNetworkEventVersion = networkEventVersion
      finalConfirmationController = controller
      const timeout = window.setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)

      try {
        const response = await fetch(CONNECTIVITY_CHECK_URL, {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`Final connectivity check returned HTTP ${response.status}.`)
        if (!disposed && confirmationNetworkEventVersion === networkEventVersion) {
          recordReconnect()
        }
      } catch {
        if (
          !disposed &&
          confirmationNetworkEventVersion === networkEventVersion &&
          finalConfirmationController === controller
        ) {
          recordDisconnect()
        }
      } finally {
        window.clearTimeout(timeout)
        if (finalConfirmationController === controller) finalConfirmationController = null
      }
    }

    const scheduleDisconnectConfirmation = () => {
      if (disconnectConfirmationTimer !== null) return
      disconnectConfirmationTimer = window.setTimeout(() => {
        void confirmDisconnect()
      }, DISCONNECT_CONFIRMATION_MS)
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
          scheduleDisconnectConfirmation()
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
      scheduleDisconnectConfirmation()
    }

    const handleOnline = () => {
      networkEventVersion += 1
      cancelPendingDisconnect()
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
      cancelPendingDisconnect()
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

  async function runSpeedTest() {
    const controller = new AbortController()
    speedTestController.current = controller

    const latencyController = new AbortController()
    const abortLatencySampling = () => latencyController.abort()
    controller.signal.addEventListener('abort', abortLatencySampling, { once: true })

    const loadedLatencySamples: SignalSample[] = []
    const downloadSamples: SignalSample[] = []
    const uploadSamples: SignalSample[] = []
    let loadedLatencyTask: Promise<void> = Promise.resolve()

    setSpeedTestResult({
      state: 'running',
      phase: 'idle',
      downloadMbps: null,
      uploadMbps: null,
      idleLatencyMs: null,
      loadedLatencyMs: null,
      downloadSamples: [],
      uploadSamples: [],
    })

    try {
      // Measure idle latency before starting download or upload traffic.
      const idleLatencyMs = await measureIdleLatency(controller.signal, (latency) => {
        setSpeedTestResult((current) =>
          current.state === 'running'
            ? { ...current, idleLatencyMs: latency }
            : current,
        )
      })

      if (controller.signal.aborted) return

      // Start latency sampling while the speed test is running.
      loadedLatencyTask = sampleLatencyDuringLoad(latencyController.signal, (sample) => {
        loadedLatencySamples.push(sample)
        setSpeedTestResult((current) =>
          current.state === 'running'
            ? {
                ...current,
                loadedLatencyMs: medianOf(loadedLatencySamples.map((point) => point.value)),
              }
            : current,
        )
      })

      setSpeedTestResult({
        state: 'running',
        phase: 'download',
        downloadMbps: null,
        uploadMbps: null,
        idleLatencyMs,
        loadedLatencyMs: null,
        downloadSamples: [],
        uploadSamples: [],
      })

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
        idleLatencyMs,
        loadedLatencyMs: loadedLatencySamples.length
          ? medianOf(loadedLatencySamples.map((point) => point.value))
          : null,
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

      latencyController.abort()
      await loadedLatencyTask

      setSpeedTestResult({
        state: 'success',
        downloadMbps: Number(downloadMbps.toFixed(1)),
        uploadMbps: Number(uploadMbps.toFixed(1)),
        idleLatencyMs,
        loadedLatencyMs: loadedLatencySamples.length
          ? medianOf(loadedLatencySamples.map((point) => point.value))
          : null,
        downloadSamples,
        uploadSamples,
      })
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error('Speed test failed.', error)
        setSpeedTestResult({ state: 'failed' })
      }
    } finally {
      latencyController.abort()
      controller.signal.removeEventListener('abort', abortLatencySampling)
      await loadedLatencyTask
      if (speedTestController.current === controller) speedTestController.current = null
    }
  }

  function stopSpeedTest() {
    speedTestController.current?.abort()
    setSpeedTestResult({ state: 'idle' })
  }

  const speed =
    speedTestResult.state === 'running' || speedTestResult.state === 'success'
      ? speedTestResult
      : null
  const isRunning = speedTestResult.state === 'running'
  const rate = (value: number | null | undefined) =>
    value === null || value === undefined ? '—' : value.toFixed(1)
  const latency = (value: number | null | undefined) =>
    value === null || value === undefined ? '—' : `${Math.round(value)}`

  const focusRing =
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-900'

  return (
    <main className="min-h-screen bg-[#eff6ee] px-4 py-8 text-stone-900 antialiased sm:px-8 sm:py-12">
      <div className="mx-auto w-full max-w-4xl">
        <header>
          <p className="text-sm font-medium tracking-tight text-stone-500">linkwatch</p>
        </header>

        <section className="mt-12" aria-live="polite">
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className={`size-2.5 rounded-full ${isOnline ? 'bg-emerald-600' : 'bg-red-600'}`}
            />
            <h1 className="text-3xl font-semibold tracking-tight">
              {isOnline ? 'Connected' : 'Offline'}
            </h1>
          </div>
          <p className="mt-3 text-stone-600">
            {isOnline
              ? `Monitoring since ${formatTime(monitoringSince)}`
              : activeEvent
                ? `Disconnected for ${formatDuration(activeEvent.disconnectedAt, new Date(now).toISOString())}`
                : 'Disconnected'}
          </p>
          <p className="mt-1 text-sm text-stone-500">
            {events.length} {events.length === 1 ? 'interruption' : 'interruptions'}, checked every 3 seconds
          </p>
        </section>

        <section className="mt-16">
          <div className="flex items-baseline justify-between border-b border-stone-900/15 pb-3">
            <h2 className="text-base font-semibold">History</h2>
            {events.length > 0 && (
              <button
                type="button"
                onClick={clearHistory}
                className={`rounded text-sm text-stone-500 underline-offset-4 hover:text-stone-900 hover:underline ${focusRing}`}
              >
                Clear
              </button>
            )}
          </div>
          {events.length === 0 ? (
            <p className="mt-4 text-sm text-stone-500">
              No interruptions. Drops longer than 3 seconds will appear here.
            </p>
          ) : (
            <table className="mt-1 w-full text-left text-sm">
              <thead className="sr-only">
                <tr>
                  <th scope="col">Event</th>
                  <th scope="col">Time</th>
                  <th scope="col">Duration</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-900/10">
                {historyEntries.map((entry) => (
                  <tr key={entry.id}>
                    <td className="py-3 pr-4">
                      <span className="inline-flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={`size-1.5 rounded-full ${entry.kind === 'restored' ? 'bg-emerald-600' : 'bg-red-600'}`}
                        />
                        {entry.kind === 'restored' ? 'Restored' : 'Connection lost'}
                      </span>
                    </td>
                    <td className="py-3 pr-4 text-stone-500">
                      <time dateTime={entry.timestamp}>{formatTime(entry.timestamp)}</time>
                    </td>
                    <td className="py-3 text-right tabular-nums text-stone-500">{entry.duration ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="mt-16" aria-live="polite">
          <div className="flex items-baseline justify-between border-b border-stone-900/15 pb-3">
            <h2 className="text-base font-semibold">Speed test</h2>
            <button
              type="button"
              onClick={isRunning ? stopSpeedTest : runSpeedTest}
              className={`rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${focusRing} ${
                isRunning
                  ? 'border border-stone-900/30 text-stone-900 hover:bg-stone-900/5'
                  : 'bg-stone-900 text-white hover:bg-stone-700'
              }`}
            >
              {isRunning ? 'Stop' : speedTestResult.state === 'success' ? 'Run again' : 'Run test'}
            </button>
          </div>

          {speed ? (
            <div className="mt-6">
              <dl className="grid grid-cols-2 gap-x-6 gap-y-8 sm:grid-cols-4">
                <Stat label="Download" value={rate(speed.downloadMbps)} unit="Mbps">
                  <LiveWaveform
                    samples={speed.downloadSamples}
                    durationMs={
                      isRunning
                        ? SPEED_PHASE_TIMEOUT_MS
                        : speed.downloadSamples[speed.downloadSamples.length - 1]?.elapsedMs ?? 1
                    }
                  />
                </Stat>
                <Stat label="Upload" value={rate(speed.uploadMbps)} unit="Mbps">
                  <LiveWaveform
                    samples={speed.uploadSamples}
                    durationMs={
                      isRunning
                        ? SPEED_PHASE_TIMEOUT_MS
                        : speed.uploadSamples[speed.uploadSamples.length - 1]?.elapsedMs ?? 1
                    }
                  />
                </Stat>
                <Stat label="Idle latency" value={latency(speed.idleLatencyMs)} unit="ms" />
                <Stat label="Loaded latency" value={latency(speed.loadedLatencyMs)} unit="ms" />
              </dl>
              {speedTestResult.state === 'running' && (
                <div className="mt-6 flex items-center gap-3 text-sm text-stone-500">
                  <Speedometer
                    value={
                      speedTestResult.phase === 'download'
                        ? speedTestResult.downloadMbps
                        : speedTestResult.phase === 'upload'
                          ? speedTestResult.uploadMbps
                          : null
                    }
                  />
                  <p>
                    {speedTestResult.phase === 'idle'
                      ? 'Measuring idle latency…'
                      : `Measuring ${speedTestResult.phase} and latency under load…`}
                  </p>
                </div>
              )}
            </div>
          ) : speedTestResult.state === 'failed' ? (
            <p className="mt-4 text-sm text-red-700">
              The test couldn’t finish. Check your connection and run it again.
            </p>
          ) : (
            <p className="mt-4 text-sm text-stone-500">
              Measures download, upload and latency. Takes up to 32 seconds and uses up to 150 MB.
            </p>
          )}
        </section>

        <footer className="mt-20 text-xs leading-relaxed text-stone-500">
          <p>
            Runs only while this tab is open, and background tabs may be throttled. Browsers don’t
            report which adapter is in use. History stays on this device.
          </p>
        </footer>
      </div>
    </main>
  )
}

export default App