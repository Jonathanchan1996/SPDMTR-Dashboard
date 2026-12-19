# SPDMTR Hall Effect Counter — Web Dashboard

A static web dashboard for a single-channel Hall-effect encoder counter. It
connects to the **`SPDMTR`** BLE peripheral over **Web Bluetooth**, streams the
absolute edge count in real time, plots the rate, and auto-saves the captured
data locally.

Developed by Jonathan CHAN, ECE, HKUST.

## Features
- Connects to the `SPDMTR` device via Web Bluetooth (Chrome).
- Live **rate** readout in both `edge/100ms` and `edge/s`, alongside the raw
  edge count, sample count and last-update time.
- Continuous time-series chart (Rate / Delta / Value) with dual axes
  (`edge/100ms` left, `edge/s` right), adjustable window and Y range.
- CSV export (`timestamp_iso,elapsed_ms,count,rate_100ms,rate_s`) and **local
  auto-save** to an OPFS file — no download prompt.
- Optional auto-reconnect with exponential backoff.
- **Zero count (device)** calibration button.

## Requirements
- Chrome (desktop or Android) with Bluetooth enabled. Android System WebView and
  iOS Safari do **not** support Web Bluetooth.
- A secure context: HTTPS or `http://localhost`.
- The `SPDMTR` device advertising service `0xFFE0`.

## Quick Start (local)
1. Serve the folder over HTTP (Web Bluetooth does not work from `file://`):
   - Python: `python -m http.server 8000`
   - Node.js: `npx serve .` or `npx http-server -p 8000 .`
2. Open `http://localhost:8000/` in Chrome.
3. Click `Connect` and select the `SPDMTR` device.
4. Rotate the encoder; data streams automatically and logging (with local
   auto-save) starts on connect. Use `Download CSV` or `Local files` to export.

## Live deployment (GitHub Pages)
The site is published straight from this repository by the included workflow
[.github/workflows/static.yml](.github/workflows/static.yml). Enable it once via
**Settings → Pages → Build and deployment → Source = "GitHub Actions"**; every
push to `main` then republishes the site at
`https://<owner>.github.io/<repo>/`.

## BLE Protocol
- Service: `0xFFE0` (`0000ffe0-0000-1000-8000-00805f9b34fb`).
- `0xFFE3` — **read + notify**: 4-byte big-endian `uint32` absolute edge count.
- `0xFFE4` — **write**: 1-byte command; `0x01` zeroes the on-device count.

## Project Structure
- `index.html`: page layout and UI elements.
- `style.css`: dark theme, responsive layout.
- `app.js`: Web Bluetooth logic, streaming/polling, chart rendering, CSV export
  and OPFS local auto-save.

## Notes
- Web Bluetooth permissions are session-based; reconnect after a page refresh.
- Notifications are the primary transport; `readValue()` polling is an automatic
  fallback.

## License
Copyright © 2025. All rights reserved.
