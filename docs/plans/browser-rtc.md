# Plan: headed Chrome under Xvfb, streamed over WebRTC

Status: **proposed, nothing built.** Extends `docs/plans/browser.md` (phases 0-2 shipped); it
replaces only the panel's *picture*, never the browser model or the agent's path to it.

## Why

The Browser panel is a canvas of CDP screencast frames (`server/src/browsers.ts`, `SCREENCAST` =
JPEG q60, every 2nd compositor frame). Every frame is a whole JPEG, base64 over CDP, re-sent over
the `/browser` socket, decoded with `createImageBitmap`, and paced by a two-frame ack window
(`FRAME_WINDOW`), so frame rate is bounded by round trip. Headless Chrome also rasterises on the
CPU. The result is reported as too slow to use for everyday browsing.

A video codec fixes the transport: it sends only what changed, rate-controls to the link, and the
client decodes in hardware into a `<video>`. Chrome's screencast cannot produce video, so the
picture has to come from somewhere a video encoder can read: a real display. On a server with no
display that is Xvfb.

**Not yet measured.** Phase 0 measures the current panel first. If tuning the screencast (1x
frames, a wider ack window, adaptive quality) reaches the targets below, this plan stops there.

## Goal and targets

The panel feels like a local browser on a LAN and stays usable over a remote link, with no
change to what the agent sees or does. Targets, measured by the phase 0 script, at a 1280x800
viewport:

- input to photon p50 **< 100 ms** on LAN (pointer move to the pixel changing on the client);
- **>= 30 fps sustained while scrolling** a long page;
- **< 5 Mbit/s** average while scrolling, < 0.5 Mbit/s for a static page;
- **< 1 core** per watched tab for capture and encode (software x264).

## What stays

- **One Chrome per project, the server's**, launched by puppeteer-core over
  `--remote-debugging-pipe`. Headed changes the launch flags, not the pipe.
- **The agent path is untouched**: `builtin:browser`, `/bm`, AX snapshots, `captureScreenshot`,
  `runExclusive`, `untilDialog`, `tabs.json` as the restore, `browser_activity`.
- **Input stays CDP** (`dispatchInput`), on the `/browser` WebSocket, merged by `coalesceInput`,
  serialised per tab with the agent's. One input path is what lets the panel draw what the agent
  does. (X-level input via XTest is an open question, not v1.)
- **All JSON state** (tabs, front, dialog, agent activity, viewport) stays absolute on the socket.
- **The screencast stays, as the fallback transport**: for a host without Xvfb (macOS, Windows),
  a link where ICE fails (a Cloudflare tunnel carries no UDP), and an old client. Never removed.

## Shape

### Display and windows (`server/src/browser-display.ts`, new)

- One **Xvfb per running browser host**, started with `-displayfd` (no display-number races),
  `-nolisten tcp`, a large screen (e.g. 4096x4096x24), killed with the host in `doClose` and by
  `killProjectBrowsers`. `MAX_BROWSERS` (4) still caps it.
- Chrome launches `headless: false` with `DISPLAY` set and, because occluded or off-screen windows
  are otherwise throttled and the agent drives tabs nobody watches:
  `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding
  --disable-background-timer-throttling`. Also `--disable-session-crashed-bubble`, plus profile
  prefs so Chrome's own restore never doubles `tabs.json` (to be confirmed in the spike).
- **Every tab is its own window** (`Target.createTarget({ newWindow: true })`; `adoptPage` moves
  a popup's tab into one too). There is no window manager, so there are no decorations, and
  **watched windows are tiled without overlap** by a pure allocator (shelf packing, unit-tested).
  Unwatched windows are parked off the tiled area. A tile never overlaps another, because X
  without a compositor does not paint an occluded region.
- **A tab's viewport is its window's content size**, set with `Browser.setWindowBounds`, not
  `Emulation.setDeviceMetricsOverride`, so the X pixels are the page's pixels. The grab region
  is the content area: window bounds minus Chrome's toolbar inset, measured per window once
  (`outerHeight - innerHeight`). The tab strip and omnibox are cropped out; the panel's toolbar
  stays the UI.
- **DPR is per host, not per viewer** (`--force-device-scale-factor`, config, default 1). Today a
  retina panel gets a 2x screencast; under this transport it gets 1x scaled up unless the host is
  set to 2. Named as a regression, see open questions.
- `viewportOwner` rules stay exactly as they are (`followInput`, `scheduleViewport`, agent wins);
  only `applyViewport`'s last step changes from `page.setViewport` to resizing the window.

### Encoder (`server/src/browser-encoder.ts`, new)

- **One encoder per watched tab, shared by all its watchers**, started and stopped from the same
  place `updateCast` starts and stops the screencast: no watcher, no process.
- v1 is ffmpeg: `x11grab -video_size WxH -framerate 30 -i :N+x,y` → H.264 constrained baseline
  (`libx264 -preset ultrafast -tune zerolatency`, or `h264_vaapi`/`h264_nvenc` when present and
  probed) → RTP to a loopback UDP port. A resize or a re-tile restarts it; a keyframe is forced on
  a new watcher (restart, or `-force_key_frames` on a signal; spike decides).
- Which encoders exist is **measured** at status time (`ffmpeg -encoders` plus a one-frame trial
  encode), never assumed, and cached like `locateChrome()`.
- Bitrate is set by the **slowest watcher** (REMB/TWCC from its peer) because the encode is
  shared. Per-viewer adaptation (simulcast, or a second encode) is phase 4.

### WebRTC (`server/src/browser-rtc.ts`, new)

- **One peer connection per viewer**, server-offered, `sendonly` video, no audio, no data channel
  (input stays on the socket). The encoder's RTP is forwarded to each watcher's track without
  re-encoding. A front-tab switch replaces the track's source; it does not renegotiate.
- Library: **werift** (pure TypeScript, no native build, nothing for pm2 or `setup.sh` to
  compile). **node-datachannel** (libdatachannel) is the fallback if werift's per-packet CPU cost
  misses the core target at four watchers. Chosen in the spike, not now.
- Signalling rides the existing socket: `rtcOffer` / `rtcIce` (server) and `rtcAnswer` /
  `rtcIce` / `rtcFailed` (client). Additive messages, so `BROWSER_PROTOCOL_VERSION` stays 1. The
  binary frame header is unchanged.
- ICE servers come from config (`browserIceServers` in `data/config.json`, empty by default:
  host candidates only). TURN is the operator's to run (coturn, or TURN over TLS on 443 for a
  proxied deploy). The harness ships none.

### Transport choice and fallback

- `GET /api/browser/status` and `hello` gain `transports: ("screencast" | "rtc")[]`, **measured**
  (Xvfb binary, ffmpeg with an H.264 encoder, the WebRTC library loads). Feature `browserRtc` in
  `compat.ts` FEATURES gates the client.
- A viewer asks for `rtc` with `watch`. If ICE has not connected within 5 s, or the track has
  carried no frame within 5 s, the client sends `rtcFailed`. The viewer falls back to the
  screencast for that connection and says so in the panel's toolbar. Per viewer, so a phone on a
  tunnel and a desktop on the LAN can watch the same tab over different transports.
- A host runs headed or headless for its whole life. A config change takes effect on the next
  launch, never mid-session. Headed Chrome still screencasts, so fallback viewers work on a
  headed host.

### Client

- `lib/workspace/browser-rtc.ts` (new): `RTCPeerConnection` driven by the socket's signalling
  messages, handing a `MediaStream` to the panel. `browser-socket.ts` stays the one socket.
- `browser-panel.tsx` draws a `<video muted playsinline>` (object-fit contain, so letterboxing is
  the element's) when the transport is `rtc`, and the canvas otherwise. The pointer handlers do
  not change.
- `browser-input.ts` stays pure. Its `FrameGeometry` comes from the `viewport` message under
  `rtc` (CSS size, `pageScaleFactor` 1, `offsetTop` 0, because the grab is the content area)
  instead of the frame header. `browser-input.check.mjs` gains the `rtc` geometry cases.
- Electron, the PWA and a phone take the same path. Electron opens no debugging port, unchanged.

### Headed-only gaps (must ship with it, not after)

A headed Chrome draws browser UI that headless never drew, and all of it falls outside the
cropped grab, so the reader cannot see it or answer it:

- **File chooser**: a GTK dialog on the Xvfb display. Intercept with
  `Page.setInterceptFileChooserDialog` (plan phase 3 in `browser.md`, now required).
- **Permission prompts**: deny by default through `Browser.setPermission`; granting is later.
- **Download bubble / infobars**: `--disable-infobars`, downloads to the profile via
  `Browser.setDownloadBehavior`.
- **`alert()`**: already intercepted through `page.on("dialog")`. Confirm in the spike that the
  native dialog is not also drawn into the content area.

## Risks

- **WSL2 (this machine) NATs UDP.** In the default network mode the host candidates are WSL's
  internal address, and Windows' localhost forwarding is TCP only. Needs `networkingMode=mirrored`
  or a TURN relay. The spike checks it before anything else is built.
- **Tiling on one X screen** is the least-proven part. If the content-area crop or occlusion
  misbehaves, fall back to **one Xvfb per watched tab** (more processes, simpler capture).
- **CPU**: four watched tabs at software x264 can take most of a small host. The encoder cap
  falls a viewer back to the screencast rather than failing.
- **Linux only.** Other hosts keep the screencast, by measurement, not by platform check.

## Phases

0. **Baseline and spike (gate, ~2 days).** Extend `server/scripts/browser-spike.mjs` to measure
   the *current* panel (input to photon, scrolling fps, bitrate) on localhost, LAN and through
   `dev:tunnel`. Then a throwaway: Xvfb + headed Chrome, two tiled windows, ffmpeg x11grab region
   → werift → a test page. Measure the same numbers, plus CPU per tab, occlusion throttling,
   Chrome's own restore vs `tabs.json`, `alert()` drawing, and UDP across WSL2. **Stop** if the
   screencast tuned in an afternoon is within the targets, or headed misses them.
1. **Display and encoder, server only**: `browser-display.ts`, `browser-encoder.ts`, headed launch
   behind config (`browserDisplay: "xvfb" | "headless"`, default headless), measured
   `transports`, the window/viewport change, the headed-only gaps. Screencast still the only
   transport. `browsers.test.ts` passes unchanged on the fake launcher.
2. **WebRTC transport**: `browser-rtc.ts`, signalling, `browserRtc` feature, client `<video>`,
   ICE fallback. Default flips to `xvfb` where measured available.
3. **Polish**: hardware encoders, per-viewer bitrate (simulcast), TURN guidance in
   `docs/architecture.md`, a toolbar readout of transport and bitrate.
4. **Optional**: audio (PulseAudio null sink → Opus), X clipboard sync.

## Tests

- Pure, under Node: the tiling allocator, the grab-region arithmetic, the transport choice and
  fallback state machine, the `rtc` geometry in `browser-input.check.mjs`.
- `browsers.test.ts` / `browser-mcp.test.ts`: unchanged behaviour on the fake launcher, and a
  real-Xvfb case that skips with a stated reason when Xvfb or ffmpeg is absent.
- No visual testing (CLAUDE.md): the phase 0 script's numbers are the verification, re-run at the
  end of phase 2 and recorded here.

## Docs to change when it ships

- `CLAUDE.md` rule "one headless Chrome per project, over a pipe" becomes headless *or* headed
  under Xvfb, still over a pipe, picture by WebRTC with the screencast as fallback.
- `docs/client.md` "The Browser panel" (frames, pacing, geometry) and
  `docs/mcp-and-workflows.md` "Driving the browser" (headed flags, permissions, file chooser).
- `setup.sh`: Xvfb and ffmpeg listed as optional, with what is lost without them.

## Open questions

1. **Per-viewer DPR**: accept a per-host scale factor, or size windows at `css x dpr` with
   emulated `deviceScaleFactor` and scale the grab? The second is sharper and riskier.
2. **werift vs node-datachannel vs GStreamer `webrtcbin`** (encode and WebRTC in one out-of-process
   pipeline, but GStreamer plugins as a system dependency). Decided by phase 0 numbers.
3. **Input over XTest** instead of CDP for the panel: lower latency, no wait for Chrome to draw,
   but a second input path the agent's queue cannot serialise against. Not v1.
4. **Default on**: should a measured-capable host default to `xvfb` after phase 2, or stay opt-in
   for a release?
