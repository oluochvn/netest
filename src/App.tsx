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
      loadedLatencyMs: number | null
      downloadSamples: SignalSample[]
      uploadSamples: SignalSample[]
    }
  | {
      state: 'success'
      downloadMbps: number
      uploadMbps: number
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
  const [pingTestResult, setPingTestResult] = useState<PingTestResult>({ state: 'idle' })
  const [speedTestResult, setSpeedTestResult] = useState<SpeedTestResult>({ state: 'idle' })
  const pingTestController = useRef<AbortController | null>(null)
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
    const samples: SignalSample[] = []

    try {
      await measurePingSample(controller.signal)
      if (controller.signal.aborted) return
      const startedAt = performance.now()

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
    const latencyController = new AbortController()
    const abortLatencySampling = () => latencyController.abort()
    controller.signal.addEventListener('abort', abortLatencySampling, { once: true })
    const loadedLatencySamples: SignalSample[] = []
    const loadedLatencyTask = sampleLatencyDuringLoad(latencyController.signal, (sample) => {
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
    const downloadSamples: SignalSample[] = []
    const uploadSamples: SignalSample[] = []
    setSpeedTestResult({
      state: 'running',
      phase: 'download',
      downloadMbps: null,
      uploadMbps: null,
      loadedLatencyMs: null,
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
    <main className="min-h-screen bg-[#f4f6f8] font-sans text-[#0d1b2a]">
      <header className="border-b border-[#dde3ea] bg-white">
        <a className="mx-auto flex h-[72px] max-w-[1120px] items-center gap-2.5 px-6 text-[18px] font-bold tracking-[-0.02em] no-underline" href="#" aria-label="Linkwatch home">
          <span className="grid size-8 place-items-center rounded-[10px] bg-[#0d1b2a] text-white" aria-hidden="true">
            <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8.5 15.5 6.8 17.2a3.1 3.1 0 0 1-4.4-4.4l4-4a3.1 3.1 0 0 1 4.4 0" />
              <path d="m15.5 8.5 1.7-1.7a3.1 3.1 0 0 1 4.4 4.4l-4 4a3.1 3.1 0 0 1-4.4 0" />
              <path d="m8 16 8-8" />
            </svg>
          </span>
          <span>linkwatch</span>
        </a>
      </header>

      <section className="mx-auto max-w-[1120px] px-6 pb-8 pt-12">
        <div className="mb-6">
          <h1 className="m-0 text-[32px] leading-tight font-bold tracking-[-0.03em]">Network status</h1>
          <p className="mt-2 mb-0 text-[15px] text-[#617083]">Checking your internet connection every 3 seconds. History stays on this device.</p>
        </div>

        <section className={`grid grid-cols-[56px_minmax(0,1fr)_auto] items-center gap-5 rounded-[18px] border px-6 py-7 ${isOnline ? 'border-[#b8dec9] bg-[#eef8f2]' : 'border-[#efc3c3] bg-[#fff2f2]'}`} aria-live="polite">
          <div className={`grid size-14 place-items-center rounded-full ${isOnline ? 'bg-[#16875c] text-white' : 'bg-[#c43d3d] text-white'}`} aria-hidden="true">
            {isOnline ? (
              <svg className="size-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5 9.2 17 19 7" /></svg>
            ) : (
              <svg className="size-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="m7 7 10 10M17 7 7 17" /></svg>
            )}
          </div>
          <div>
            <span className={`text-[11px] font-bold tracking-[0.14em] ${isOnline ? 'text-[#16875c]' : 'text-[#c43d3d]'}`}>{isOnline ? 'ALL CLEAR' : 'CONNECTION LOST'}</span>
            <h2 className="mt-1 mb-1 text-[24px] leading-tight">{isOnline ? 'You’re connected' : 'You’re offline'}</h2>
            <p className="m-0 text-[14px] text-[#617083]">{isOnline ? 'We’re keeping an eye on your connection.' : 'We’ll log the moment you’re back.'}</p>
          </div>
          <div className="text-right">
            <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">{isOnline ? 'MONITORING SINCE' : 'DISCONNECTED FOR'}</span>
            <strong className="mt-1 block text-[14px]">
              {isOnline
                ? formatTime(monitoringSince)
                : activeEvent
                  ? formatDuration(activeEvent.disconnectedAt, new Date(now).toISOString())
                  : '—'}
            </strong>
          </div>
        </section>

        <div className="mt-10 mb-4 flex items-end justify-between">
          <div>
            <h2 className="m-0 text-[20px] font-bold">Connection history</h2>
            <p className="mt-1 mb-0 text-[13px] text-[#617083]">Disconnects and restorations are listed separately.</p>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-[12px] text-[#7d8997]">{historyEntries.length} {historyEntries.length === 1 ? 'event' : 'events'}</span>
            {events.length > 0 && (
              <button type="button" className="rounded-lg border border-[#d6dde5] bg-white px-3 py-2 text-[12px] font-semibold text-[#405064] hover:bg-[#f8fafb]" onClick={clearHistory}>Clear history</button>
            )}
          </div>
        </div>

        {events.length === 0 ? (
          <div className="flex min-h-40 flex-col items-center justify-center rounded-[14px] border border-[#dde3ea] bg-white text-center">
            <span className="mb-3 grid size-11 place-items-center rounded-full bg-[#edf2f6] text-[#7d8997]" aria-hidden="true">
              <svg className="size-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h4l2.2-6 3.6 12 2.2-6H20" /></svg>
            </span>
            <strong className="text-[14px]">No interruptions recorded</strong>
            <p className="mt-1 mb-0 text-[13px] text-[#7d8997]">Disconnects will show up here with their start and return times.</p>
          </div>
        ) : (
          <div className="overflow-hidden rounded-[14px] border border-[#dde3ea] bg-white">
            <table className="w-full border-collapse text-left">
              <thead className="border-b border-[#e7ecf1] text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">
                <tr>
                  <th className="px-5 py-3" scope="col">EVENT</th>
                  <th className="px-5 py-3" scope="col">TIME</th>
                  <th className="px-5 py-3" scope="col">DURATION</th>
                </tr>
              </thead>
              <tbody>
                {historyEntries.map((entry) => (
                  <tr className="border-b border-[#edf1f4] text-[13px] last:border-0" key={entry.id}>
                    <td className="px-5 py-4">
                      <span className="flex items-center gap-2.5">
                        <span className={`grid size-6 place-items-center rounded-full text-[11px] font-bold ${entry.kind === 'restored' ? 'bg-[#dff3e7] text-[#16875c]' : 'bg-[#ffe5e5] text-[#c43d3d]'}`} aria-hidden="true">
                          {entry.kind === 'restored' ? '✓' : '!'}
                        </span>
                        <span>{entry.kind === 'restored' ? 'Connection restored' : 'Connection lost'}</span>
                      </span>
                    </td>
                    <td className="px-5 py-4 text-[#617083]"><time dateTime={entry.timestamp}>{formatTime(entry.timestamp)}</time></td>
                    <td className="px-5 py-4 text-[#617083]">{entry.duration ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="mt-5 grid grid-cols-[1fr_auto] items-center rounded-[14px] border border-[#dde3ea] bg-white px-5 py-4" aria-live="polite">
          <div className="flex flex-col">
            <strong className="text-[14px]">Idle latency</strong>
            <span className="mt-1 text-[12px] text-[#7d8997]">{PING_TEST_DURATION_MS / 1000}-second Cloudflare edge HTTP median · idle connection, not ICMP</span>
          </div>
          <div className="flex items-center gap-4">
            {pingTestResult.state === 'success' && (
              <span className="text-right">
                <strong className="block text-[16px]">{pingTestResult.latency} ms</strong>
                <span className="block text-[11px] text-[#7d8997]">{pingTestResult.responses}/{pingTestResult.total} probes replied</span>
              </span>
            )}
            {pingTestResult.state === 'failed' && (
              <span className="text-[13px] font-semibold text-[#c43d3d]">No response</span>
            )}
            <button
              type="button"
              className="rounded-[9px] border border-[#ccd5df] bg-white px-4 py-2.5 text-[13px] font-bold text-[#405064] disabled:cursor-not-allowed disabled:opacity-50"
              onClick={pingTestResult.state === 'running' ? stopPingTest : runPingTest}
              disabled={speedTestResult.state === 'running'}
            >
              {pingTestResult.state === 'running'
                ? 'Stop latency test'
                : 'Test idle latency'}
            </button>
          </div>
          {pingTestResult.state === 'running' && (
            <div className="col-span-2 mt-4 grid grid-cols-[130px_130px_1fr] gap-4 border-t border-[#edf1f4] pt-4">
              <div>
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">LAST SAMPLE</span>
                <strong className="mt-1 block text-[#16875c]" key={pingTestResult.completed}>
                  {pingTestResult.completed === 0
                    ? 'Waiting…'
                    : pingTestResult.latestLatency === null
                      ? 'No response'
                      : `${Math.round(pingTestResult.latestLatency)} ms`}
                </strong>
              </div>
              <div>
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">MEDIAN SO FAR</span>
                <strong className="mt-1 block">
                  {pingTestResult.median === null
                    ? '—'
                    : `${Math.round(pingTestResult.median)} ms`}
                </strong>
              </div>
              <div className="text-[#16875c]">
                <LiveWaveform
                  samples={pingTestResult.samples}
                  durationMs={PING_TEST_DURATION_MS}
                />
                <small className="block text-right text-[11px] text-[#7d8997]">{pingTestResult.responses}/{pingTestResult.total} replies</small>
              </div>
            </div>
          )}
          {pingTestResult.state === 'success' && (
            <div className="col-span-2 mt-3 text-[#16875c]">
              <LiveWaveform
                samples={pingTestResult.samples}
                durationMs={pingTestResult.samples[pingTestResult.samples.length - 1]?.elapsedMs ?? 1}
              />
            </div>
          )}
        </div>

        <section className="mt-5 rounded-[14px] border border-[#dde3ea] bg-white px-5 py-5" aria-live="polite">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="m-0 text-[16px]">Speed test</h2>
              <p className="mt-1 mb-0 text-[12px] text-[#7d8997]">Up to 20 sec · max 100 MB down / 50 MB up</p>
            </div>
            <button
              type="button"
              className="rounded-[9px] bg-[#0d1b2a] px-4 py-2.5 text-[13px] font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
              onClick={speedTestResult.state === 'running' ? stopSpeedTest : runSpeedTest}
              disabled={pingTestResult.state === 'running'}
            >
              {speedTestResult.state === 'running'
                ? 'Stop test'
                : 'Run speed test'}
            </button>
          </div>
          {speedTestResult.state === 'success' && (
            <div className="mt-5 grid grid-cols-3 gap-4">
              <div className="rounded-xl bg-[#f4f7f9] px-4 py-3 text-[#16875c]">
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">DOWNLOAD</span>
                <strong className="mt-1 block text-[28px] text-[#0d1b2a]">{speedTestResult.downloadMbps}<small className="ml-1 text-[12px] text-[#7d8997]">Mbps</small></strong>
                <LiveWaveform
                  samples={speedTestResult.downloadSamples}
                  durationMs={speedTestResult.downloadSamples[speedTestResult.downloadSamples.length - 1]?.elapsedMs ?? 1}
                />
              </div>
              <div className="rounded-xl bg-[#f4f7f9] px-4 py-3 text-[#16875c]">
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">UPLOAD</span>
                <strong className="mt-1 block text-[28px] text-[#0d1b2a]">{speedTestResult.uploadMbps}<small className="ml-1 text-[12px] text-[#7d8997]">Mbps</small></strong>
                <LiveWaveform
                  samples={speedTestResult.uploadSamples}
                  durationMs={speedTestResult.uploadSamples[speedTestResult.uploadSamples.length - 1]?.elapsedMs ?? 1}
                />
              </div>
              <div className="rounded-xl bg-[#f4f7f9] px-4 py-3">
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">LOADED LATENCY</span>
                <strong className="mt-1 block text-[28px] text-[#0d1b2a]">
                  {speedTestResult.loadedLatencyMs === null
                    ? '—'
                    : `${Math.round(speedTestResult.loadedLatencyMs)} ms`}
                </strong>
                <span className="text-[11px] text-[#7d8997]">During download and upload</span>
              </div>
            </div>
          )}
          {speedTestResult.state === 'running' && (
            <div className="mt-5 grid grid-cols-[1fr_1fr_1fr_2fr] items-end gap-4">
              <div>
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">DOWNLOAD</span>
                <strong className="mt-1 block text-[18px]">
                  {speedTestResult.downloadMbps === null
                    ? '—'
                    : `${speedTestResult.downloadMbps.toFixed(1)} Mbps`}
                </strong>
              </div>
              <div>
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">UPLOAD</span>
                <strong className="mt-1 block text-[18px]">
                  {speedTestResult.uploadMbps === null
                    ? '—'
                    : `${speedTestResult.uploadMbps.toFixed(1)} Mbps`}
                </strong>
              </div>
              <div>
                <span className="block text-[10px] font-bold tracking-[0.12em] text-[#7d8997]">LOADED LATENCY</span>
                <strong className="mt-1 block text-[18px]">
                  {speedTestResult.loadedLatencyMs === null
                    ? '—'
                    : `${Math.round(speedTestResult.loadedLatencyMs)} ms`}
                </strong>
              </div>
              <div className="text-[#16875c]">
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
            <p className="mt-4 mb-0 text-[13px] font-semibold text-[#c43d3d]">The speed test couldn’t finish. Check your connection and try again.</p>
          )}
        </section>

        <aside className="mt-5 flex gap-3 rounded-[12px] border border-[#dce5ee] bg-[#edf4fb] px-4 py-3.5 text-[12px] leading-relaxed text-[#52657a]">
          <span className="grid size-5 shrink-0 place-items-center rounded-full bg-[#718398] text-[11px] font-bold text-white" aria-hidden="true">i</span>
          <p className="m-0"><strong className="text-[#405064]">About this monitor</strong> — A check is sent every 3 seconds to confirm internet access over any available connection (Wi-Fi or Ethernet). Browsers don’t expose adapter-specific status, and background tabs may be throttled. Keep this page open for the fastest updates.</p>
        </aside>
      </section>
      <footer className="mx-auto flex max-w-[1120px] items-center justify-between px-6 py-6 text-[10px] font-bold tracking-[0.1em] text-[#7d8997]"><span>LINKWATCH</span><span className="font-normal normal-case tracking-normal">Monitoring runs in this browser tab</span></footer>
    </main>
  )
}

export default App
