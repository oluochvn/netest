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
