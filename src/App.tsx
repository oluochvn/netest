import { useEffect, useRef, useState } from 'react'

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
    <svg className="h-8 w-full" viewBox="0 0 300 32" aria-hidden="true">
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx={lastPoint.x} cy={lastPoint.y} r="2.2" fill="currentColor" />
    </svg>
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

  return (
    <main className="min-h-screen bg-white font-sans text-black">
      <header className="border-b border-neutral-200 bg-white">
        <div className="mx-auto flex h-[72px] max-w-[1240px] items-center px-5 sm:px-8">
        <a className="flex items-center gap-3 text-[17px] font-bold tracking-[-0.04em] text-black no-underline" href="#" aria-label="Linkwatch home">
          <span className="grid size-9 place-items-center bg-black text-white" aria-hidden="true">
            <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8.5 15.5 6.8 17.2a3.1 3.1 0 0 1-4.4-4.4l4-4a3.1 3.1 0 0 1 4.4 0" />
              <path d="m15.5 8.5 1.7-1.7a3.1 3.1 0 0 1 4.4 4.4l-4 4a3.1 3.1 0 0 1-4.4 0" />
              <path d="m8 16 8-8" />
            </svg>
          </span>
          <span>linkwatch</span>
        </a>
        </div>
      </header>

      <section className="mx-auto max-w-[1240px] px-5 pb-10 pt-9 sm:px-8 sm:pt-12">
        <div className="mb-7 flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
          <div>
            <span className="text-[10px] font-bold tracking-[0.18em] text-neutral-600">YOUR NETWORK, AT A GLANCE</span>
            <h1 className="mt-2 mb-0 text-[36px] leading-[1.05] font-semibold tracking-[-0.055em] sm:text-[46px]">Connection overview</h1>
            <p className="mt-3 mb-0 max-w-[560px] text-[14px] leading-6 text-neutral-600">A clear view of your connection health, speed tests, and interruptions.</p>
          </div>
          <span className="w-fit border border-neutral-300 bg-white px-3.5 py-2 text-[11px] font-medium text-neutral-700">Checks every 3 seconds</span>
        </div>

        <section className={`relative overflow-hidden border border-black px-6 py-7 shadow-[0_12px_30px_-24px_rgba(0,0,0,0.5)] sm:px-9 sm:py-9 ${isOnline ? 'bg-black text-white' : 'bg-white text-black'}`} aria-live="polite">
          <div className="flex flex-col gap-7 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-4">
          <div className={`mt-1 grid size-12 shrink-0 place-items-center ${isOnline ? 'bg-white text-black' : 'bg-black text-white'}`} aria-hidden="true">
            {isOnline ? (
              <svg className="size-7" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m9.2 17.4-5.5-5.5 1.8-1.8 3.7 3.7 9.3-9.3 1.8 1.8z" /></svg>
            ) : (
              <svg className="size-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="m7 7 10 10M17 7 7 17" /></svg>
            )}
          </div>
          <div>
            <span className={`text-[10px] font-bold tracking-[0.17em] ${isOnline ? 'text-neutral-300' : 'text-neutral-600'}`}>{isOnline ? 'CONNECTION HEALTHY' : 'CONNECTION LOST'}</span>
            <h2 className="mt-1 mb-1 text-[26px] leading-tight font-semibold tracking-[-0.035em] sm:text-[30px]">{isOnline ? 'You’re connected' : 'You’re offline'}</h2>
            <p className={`m-0 text-[13px] ${isOnline ? 'text-neutral-300' : 'text-neutral-600'}`}>{isOnline ? 'Your connection is being monitored in this tab.' : 'We’ll record the restoration when service returns.'}</p>
          </div>
          </div>
          <div className={`grid grid-cols-2 gap-6 border-t pt-5 sm:min-w-[320px] sm:border-t-0 sm:border-l sm:pl-9 sm:pt-0 ${isOnline ? 'border-white/20' : 'border-neutral-300'}`}>
            <div>
            <span className={`block text-[9px] font-bold tracking-[0.15em] ${isOnline ? 'text-neutral-400' : 'text-neutral-500'}`}>{isOnline ? 'MONITORING SINCE' : 'DISCONNECTED FOR'}</span>
            <strong className="mt-2 block text-[13px] font-medium">
              {isOnline
                ? formatTime(monitoringSince)
                : activeEvent
                  ? formatDuration(activeEvent.disconnectedAt, new Date(now).toISOString())
                  : '—'}
            </strong>
            </div>
            <div>
              <span className={`block text-[9px] font-bold tracking-[0.15em] ${isOnline ? 'text-neutral-400' : 'text-neutral-500'}`}>HISTORY</span>
              <strong className="mt-2 block text-[13px] font-medium">{events.length} {events.length === 1 ? 'interruption' : 'interruptions'}</strong>
            </div>
          </div>
          </div>
        </section>

        <div className="mt-6 grid grid-cols-1 items-start gap-5 lg:grid-cols-[1.08fr_0.92fr]">
        <section className="overflow-hidden border border-neutral-300 bg-white shadow-[0_16px_40px_-34px_rgba(0,0,0,0.35)]">
        <div className="flex items-center justify-between gap-3 px-5 py-5 sm:px-6">
          <div>
            <span className="text-[9px] font-bold tracking-[0.16em] text-neutral-500">CONNECTION LOG</span>
            <h2 className="mt-1 mb-0 text-[19px] font-semibold tracking-[-0.03em]">Connection history</h2>
            <p className="mt-1 mb-0 text-[12px] text-neutral-600">Only confirmed interruptions appear here.</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="bg-neutral-100 px-2.5 py-1.5 text-[10px] font-semibold text-neutral-700">{historyEntries.length} {historyEntries.length === 1 ? 'event' : 'events'}</span>
            {events.length > 0 && (
              <button type="button" className="border border-neutral-400 bg-white px-2.5 py-1.5 text-[10px] font-semibold text-neutral-800 transition-colors hover:bg-neutral-100" onClick={clearHistory}>Clear</button>
            )}
          </div>
        </div>

        {events.length === 0 ? (
          <div className="mx-5 mb-5 flex min-h-[220px] flex-col items-center justify-center border border-dashed border-neutral-400 bg-neutral-50 px-5 text-center sm:mx-6 sm:mb-6">
            <span className="grid size-11 place-items-center bg-neutral-200 text-black" aria-hidden="true">
              <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h4l2.2-6 3.6 12 2.2-6H20" /></svg>
            </span>
            <strong className="mt-3 text-[13px] font-semibold text-black">All quiet so far</strong>
            <p className="mt-1 mb-0 max-w-[230px] text-[11px] leading-5 text-neutral-600">If your connection drops for more than 3 seconds, the event will show here.</p>
          </div>
        ) : (
          <div className="max-h-[390px] overflow-auto border-t border-neutral-200">
            <table className="w-full border-collapse text-left">
              <thead className="sticky top-0 bg-neutral-100 text-[9px] font-bold tracking-[0.12em] text-neutral-600">
                <tr>
                  <th className="px-4 py-3 sm:px-6" scope="col">EVENT</th>
                  <th className="px-4 py-3" scope="col">TIME</th>
                  <th className="px-4 py-3 text-right sm:px-6" scope="col">DURATION</th>
                </tr>
              </thead>
              <tbody>
                {historyEntries.map((entry) => (
                  <tr className="border-t border-neutral-200 text-[11px] sm:text-[12px]" key={entry.id}>
                    <td className="px-4 py-3.5 sm:px-6">
                      <span className="flex items-center gap-2">
                        <span className={`grid size-5 shrink-0 place-items-center text-[9px] font-bold ${entry.kind === 'restored' ? 'bg-neutral-200 text-black' : 'bg-black text-white'}`} aria-hidden="true">
                          {entry.kind === 'restored' ? '✓' : '!'}
                        </span>
                        <span className="whitespace-nowrap font-medium text-black">{entry.kind === 'restored' ? 'Restored' : 'Connection lost'}</span>
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-neutral-600"><time dateTime={entry.timestamp}>{formatTime(entry.timestamp)}</time></td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right font-medium text-neutral-800 sm:px-6">{entry.duration ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        </section>

        <section className="overflow-hidden border border-neutral-300 bg-white shadow-[0_16px_40px_-34px_rgba(0,0,0,0.35)]" aria-live="polite">
          <div className="flex items-center justify-between gap-4 px-5 py-5 sm:px-6">
            <div>
              <span className="text-[9px] font-bold tracking-[0.16em] text-neutral-500">NETWORK TOOLS</span>
              <h2 className="mt-1 mb-0 text-[19px] font-semibold tracking-[-0.03em]">Speed test</h2>
              <p className="mt-1 mb-0 text-[12px] text-neutral-600">Up to 32 sec · max 100 MB down / 50 MB up</p>
            </div>
            <button
              type="button"
              className={`shrink-0 border border-black px-4 py-3 text-[12px] font-bold transition-colors ${speedTestResult.state === 'running' ? 'bg-white text-black hover:bg-neutral-200' : 'bg-black text-white hover:bg-neutral-800'}`}
              onClick={speedTestResult.state === 'running' ? stopSpeedTest : runSpeedTest}
            >
              {speedTestResult.state === 'running'
                ? 'Stop test'
                : 'Run speed test'}
            </button>
          </div>
          <div className="border-t border-neutral-200 px-5 py-5 sm:px-6">
          {speedTestResult.state === 'success' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <div className="border border-neutral-300 bg-neutral-50 p-4 text-black">
                <span className="block text-[9px] font-bold tracking-[0.14em] text-neutral-600">DOWNLOAD</span>
                <strong className="mt-2 block text-[27px] leading-none font-semibold tracking-[-0.05em] text-black">{speedTestResult.downloadMbps}<small className="ml-1.5 text-[11px] font-medium tracking-normal text-neutral-600">Mbps</small></strong>
                <div className="mt-3"><LiveWaveform samples={speedTestResult.downloadSamples} durationMs={speedTestResult.downloadSamples[speedTestResult.downloadSamples.length - 1]?.elapsedMs ?? 1} /></div>
              </div>
              <div className="border border-neutral-300 bg-neutral-50 p-4 text-black">
                <span className="block text-[9px] font-bold tracking-[0.14em] text-neutral-600">UPLOAD</span>
                <strong className="mt-2 block text-[27px] leading-none font-semibold tracking-[-0.05em] text-black">{speedTestResult.uploadMbps}<small className="ml-1.5 text-[11px] font-medium tracking-normal text-neutral-600">Mbps</small></strong>
                <div className="mt-3"><LiveWaveform samples={speedTestResult.uploadSamples} durationMs={speedTestResult.uploadSamples[speedTestResult.uploadSamples.length - 1]?.elapsedMs ?? 1} /></div>
              </div>
              <div className="border border-neutral-300 bg-neutral-100 p-4">
                <span className="block text-[9px] font-bold tracking-[0.14em] text-neutral-600">IDLE LATENCY</span>
                <strong className="mt-2 block text-[27px] leading-none font-semibold tracking-[-0.05em] text-black">
                  {speedTestResult.idleLatencyMs === null ? '—' : `${Math.round(speedTestResult.idleLatencyMs)} ms`}
                </strong>
                <p className="mt-2 mb-0 text-[10px] text-neutral-600">Before download and upload</p>
              </div>
              <div className="border border-neutral-300 bg-neutral-100 p-4">
                <span className="block text-[9px] font-bold tracking-[0.14em] text-neutral-600">LOADED LATENCY</span>
                <strong className="mt-2 block text-[27px] leading-none font-semibold tracking-[-0.05em] text-black">
                  {speedTestResult.loadedLatencyMs === null ? '—' : `${Math.round(speedTestResult.loadedLatencyMs)} ms`}
                </strong>
                <p className="mt-2 mb-0 text-[10px] text-neutral-600">While download and upload are active</p>
              </div>
            </div>
          )}
          {speedTestResult.state === 'running' && (
            <div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="border border-neutral-300 bg-neutral-50 p-3.5">
                  <span className="block text-[9px] font-bold tracking-[0.12em] text-neutral-600">DOWNLOAD</span>
                  <strong className="mt-2 block text-[17px] font-semibold text-black">{speedTestResult.downloadMbps === null ? '—' : `${speedTestResult.downloadMbps.toFixed(1)} Mbps`}</strong>
                </div>
                <div className="border border-neutral-300 bg-neutral-50 p-3.5">
                  <span className="block text-[9px] font-bold tracking-[0.12em] text-neutral-600">UPLOAD</span>
                  <strong className="mt-2 block text-[17px] font-semibold text-black">{speedTestResult.uploadMbps === null ? '—' : `${speedTestResult.uploadMbps.toFixed(1)} Mbps`}</strong>
                </div>
                <div className="border border-neutral-300 bg-neutral-100 p-3.5">
                  <span className="block text-[9px] font-bold tracking-[0.12em] text-neutral-600">IDLE LATENCY</span>
                  <strong className="mt-2 block text-[17px] font-semibold text-black">
                    {speedTestResult.idleLatencyMs === null ? 'Measuring...' : `${Math.round(speedTestResult.idleLatencyMs)} ms`}
                  </strong>
                </div>
                <div className="border border-neutral-300 bg-neutral-100 p-3.5">
                  <span className="block text-[9px] font-bold tracking-[0.12em] text-neutral-600">LOADED LATENCY</span>
                  <strong className="mt-2 block text-[17px] font-semibold text-black">{speedTestResult.loadedLatencyMs === null ? '—' : `${Math.round(speedTestResult.loadedLatencyMs)} ms`}</strong>
                </div>
              </div>
              <div className="mt-4 text-black">
                {speedTestResult.phase !== 'idle' && (
                  <LiveWaveform
                    samples={speedTestResult.phase === 'download'
                      ? speedTestResult.downloadSamples
                      : speedTestResult.uploadSamples}
                    durationMs={SPEED_PHASE_TIMEOUT_MS}
                  />
                )}
              </div>
              <p className="mt-2 mb-0 text-[10px] font-medium text-neutral-600">
                {speedTestResult.phase === 'idle'
                  ? 'Measuring idle latency before network load…'
                  : `Measuring ${speedTestResult.phase} performance and latency under load…`}
              </p>
            </div>
          )}
          {speedTestResult.state === 'failed' && (
            <div className="border border-neutral-500 bg-neutral-100 px-4 py-3 text-[12px] font-medium text-black">
              The speed test couldn’t finish. Check your connection and try again.
            </div>
          )}
          {speedTestResult.state === 'idle' && (
            <div className="flex min-h-[145px] flex-col items-center justify-center border border-dashed border-neutral-400 bg-neutral-50 px-4 text-center">
              <span className="grid size-10 place-items-center bg-neutral-200 text-black" aria-hidden="true">
                <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12h3l3-8 5 16 3-8h4" /></svg>
              </span>
              <p className="mt-3 mb-0 text-[13px] font-semibold text-black">Ready when you are</p>
              <p className="mt-1 mb-0 text-[11px] text-neutral-600">Measure download, upload, idle latency, and loaded latency.</p>
            </div>
          )}
          </div>
        </section>
        </div>

        <aside className="mt-5 flex items-start gap-3 border border-neutral-300 bg-neutral-100 px-4 py-4 text-[11px] leading-5 text-neutral-700 sm:px-5">
          <span className="mt-0.5 grid size-5 shrink-0 place-items-center bg-black text-[10px] font-bold text-white" aria-hidden="true">i</span>
          <p className="m-0"><strong className="font-semibold text-black">About this monitor</strong> — It checks internet access every 3 seconds and records interruptions lasting longer than 3 seconds. Browsers don’t expose adapter-specific status, and background tabs may be throttled. Your history stays on this device.</p>
        </aside>
      </section>
      <footer className="mx-auto flex max-w-[1240px] items-center justify-between border-t border-neutral-300 px-5 py-5 text-[9px] font-bold tracking-[0.12em] text-neutral-600 sm:px-8">
        <span>LINKWATCH</span>
        <span className="font-normal normal-case tracking-normal">Monitoring runs in this browser tab</span>
      </footer>
    </main>
  )
}

export default App
