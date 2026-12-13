# Linkwatch

Linkwatch checks internet reachability every second and records the local time
when a connection loss is detected and when connectivity returns. It uses any
available connection, including Wi-Fi or Ethernet. The event history is saved
in this browser on this device.

## Run locally

```sh
npm install
npm run dev
```

Keep the page open while monitoring. Browsers do not provide websites with
Ethernet-adapter-specific status, so Linkwatch cannot distinguish Ethernet from
Wi-Fi. The reachability check makes a small request to Google's connectivity
check endpoint; background tabs may be throttled by the browser.

The manual ping test samples HTTP response times once per second for 10 seconds
and reports the median. The latest sample, running median, and reply count
update during the test. It is an approximate browser-based latency measurement,
not an ICMP ping or a Speedtest result. Click **Stop ping test** to cancel it.

The manual speed test runs up to 10 seconds for each direction through
Cloudflare's speed-test endpoint, capped at 100 MB down and 50 MB up. It only
runs when you click the button, shows live Mbps during each phase, and reports
the final estimated throughput. Its results may differ from Ookla because the
server and test method are different. Click **Stop test** to cancel it.
