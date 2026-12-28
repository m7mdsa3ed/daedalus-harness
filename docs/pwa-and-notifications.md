# PWA, service worker & notifications

_Extracted from CLAUDE.md; the rationale behind the rules summarised there._

## One service worker, no Firebase inside it

- **One service worker, and no Firebase inside it.** `deprecated/client/src/sw.ts` is the whole
  PWA: Workbox precache, an SPA navigation route bound to the precached shell, and the
  `push`/`notificationclick` handlers. vite-plugin-pwa builds it (`strategies:
  "injectManifest"`) and `lib/pwa.tsx` registers it through `virtual:pwa-register` —
  which is the only thing that knows the worker is `/dev-sw.js?dev-sw` as a module in
  dev and a classic `/sw.js` in a build. Updates are `registerType: "prompt"`, not
  auto: a new worker installs and waits, and `registerPwa` offers it as one pinned
  toast (fixed id, so an hourly re-check replaces rather than stacks) whose
  Reload calls `updateSW(true)` — the worker only `skipWaiting()`s on that message.
  **That one toast has three faces**, because a build is a whole precache and the
  install is a download, not an instant: `watchInstalling` (off `updatefound`, and off
  the worker already in flight when `onRegisteredSW` lands) puts a *loading* toast up
  while the new worker installs, `onNeedRefresh` replaces it in place with the
  Reload/Later offer, and Reload replaces it again with a loading toast while the
  handover and reload happen. Only when something already controls the page — on a
  first install there is no old version, nothing will be offered at the end of it, and
  the announcement would be a lie. A failed install (`redundant`) dismisses the toast
  rather than leaving a spinner turning against nothing.
  **The loading face carries a real bar, and the denominator is the hard half.**
  Nothing in Workbox reports install progress, so `sw.ts` counts it: `addPlugins`
  hangs a `cacheDidUpdate` on the default precache strategy, which fires exactly
  once per entry the install actually writes, and each one posts
  `{type: "PRECACHE_PROGRESS", done, total}` to every window client. The total is
  **not** the manifest's length — an update re-fetches only the entries whose
  revision changed, three files out of ninety after a small deploy, and Workbox
  only says which those were once it has finished — so an `install` listener
  registered *before* `precacheAndRoute` (listeners run in registration order, so
  it reads the cache's existing keys before Workbox starts writing new ones into
  it) diffs the manifest's cache keys, via the public `getCacheKeyForURL`, against
  what the precache already holds. It is still a race, so the page clamps `done`
  to the total; and until the count arrives — or if the cache read throws — there
  is no bar at all, because a spinner is how "not known yet" is said and a bar
  against a total of zero is a lie that jumps. Ticks go through `toast.update`,
  never a same-id `add`: an upsert re-creates a toast the user has closed and
  resets its timer, and a progress readout must not argue with a dismissal.
  Silently taking over would swap the precache under a page whose JS is already
  running, so a lazy chunk it asks for next is a hash that no longer exists, and it
  would reload the tab mid-turn. Reloading is cheap on purpose — drafts are in
  localStorage and the turn is the server's — but it is still the user's call. The reason FCM's SDK
  is *not* in the worker is the worker's lifecycle: the browser kills it when idle and
  restarts it per event, so only top-level code is guaranteed to have run when a push
  lands — and this client has no build-time config, so a config handed over at runtime
  (postMessage, IndexedDB) races that restart and loses. FCM on the web is Web Push
  underneath, so the worker reads the raw `push` event and needs no config at all.
  The page still uses the SDK, to mint a token — and `getToken` must be passed
  `serviceWorkerRegistration`, or it goes and registers a `firebase-messaging-sw.js`
  this app does not ship — and the app it *is* passed is a **named** app per Firebase
  project, never `getApp()`: several servers can be connected at once, each with its own
  FCM project, and the default app is whichever was reached first, so a token minted
  through it carries the wrong sender id and fails silently in both directions.
  `registerPwa` unregisters the retired `firebase-messaging-sw.js`, and does it
  **before** registering, not alongside: a registration is keyed `(origin, scope)` and
  the old worker held the same `/` that `/sw.js` claims, so they are one object — racing
  the two tears down the worker that just replaced it. **The payload is therefore a
  contract, not a convention**: `server/src/push.ts` sends **data-only** messages
  carrying `title`/`body`/`sessionId`, because a `notification` block is displayed by
  whatever FCM code is in a worker and a device with the retired one still installed
  would show two. It also sends them in batches of 500 (FCM rejects a larger multicast
  outright, so one extra device would cost *everyone* the notification) with a one-hour
  `TTL` and a `Topic` — the FNV hash of title+session, because the header caps at 32
  URL-safe characters and a truncated UUID would collide, which here means a dropped
  notification. Both exist for the phone that was off overnight: the push service keeps
  only the newest message per topic, so coming back means the state of each thread
  rather than a night of history, and nothing arrives about a turn already read.
  **The body is the thread and what the turn was about, not the thread alone.**
  The event is the title ("Turn finished"), and `body` is the thread's name plus
  the message the user sent that the turn answered — and, for a failure, the
  failure's own line after it (`notifyBody`, `index.ts`). The words travel from
  the bridge's `currentTurnPrompt` through `onTurnSettled`/`onTurnEnd`
  (`acp-bridge.ts`, `bridge-host.ts`, `sessions.ts`): a turn's first prompt is
  the message, since a steer joins a turn rather than opening one. Each part is
  flattened to one line and cut at 160 characters, because the OS truncates in
  silence and the inbox row clamps at three lines. The same parts compose the
  in-app toast's detail (`noticeDetail`, `lib/notifications.ts`) and the inbox
  row's body (`addNotification`), so a notice says the same thing on every
  surface.

## Updates: the forced path and the desktop updater

- **A server that needs a newer client asks for one through one door, whichever shell it
  is.** The compatibility gate (`docs/protocol.md` "Versioning") answers `client-old` with
  an Update button, and that button calls `requestClientUpdate()` in
  `lib/client-update.ts`; `clientUpdateVia()` says which mechanism it will use, so the gate
  can word the button before it is pressed. Three answers: **`"pwa"`** — a service worker
  controls the page, and `checkForPwaUpdate` (`lib/pwa.tsx`) asks it for a newer build now
  instead of waiting for the hourly check, then hands over through the same `updateSW(true)`
  the Reload toast uses (or posts `SKIP_WAITING` itself when workbox never raised the offer —
  it stops listening after its first external update): the press is the user's call, which
  is the only thing that rule ever asked for. **`"desktop"`** — a packaged Electron shell,
  below; a dev or unpacked one gets no `update` bridge and falls to `"reload"`. **`"reload"`** — a plain tab
  with neither, where reloading fetches whatever the client host now serves. It rejects with
  a reason the gate shows (through `lib/errors.ts`), never silently.
- **The desktop shell updates itself with electron-updater, on a generic feed.** The feed
  URL is `DAEDALUS_UPDATE_URL` **at build time** — the harness has no build-time *client*
  config, but the shell's own feed is a fact about who published the binary, not about
  which server it talks to. Unset, the build has no `app-update.yml`: background checks fail
  and are logged, never a dialog, which is what a locally built shell wants. The version electron-builder stamps is the root
  `package.json`'s (passed through `extraMetadata`), the one the CHANGELOG bumps, not
  `deprecated/client/package.json`'s, so the feed and About agree. **macOS needs a signed build** —
  Squirrel.Mac will not apply an unsigned update — so an unsigned mac build can only be
  replaced by hand. A desktop build older than the gate has no gate at all, which is why
  the first `API` bump waits for one that has it to be installed.

## A click opens the thread's tab, in the page

- **A worker notification's click steers the window it controls, never reloads it.**
  `focusOrOpen` (`sw.ts`) focuses a controlled, non-popout window and posts
  `{type: "OPEN_PATH", path}`; `installWorkerNotificationClicks` (`lib/notifications.ts`,
  from `main.tsx`) turns that into `navigateTo`, and the route effect in `app-shell.tsx`
  opens or focuses the thread's tab — on a phone, the one stack's front tab. It used to be
  `client.navigate(href)`: a full reload of an app already open (every socket re-attached,
  every transcript re-replayed), and when the URL already matched it only *focused* the
  window, leaving whatever panel was in front — focusing a terminal writes no route.
  A controlled page always has the listener, because a new worker takes over only on the
  Reload that also loads the new page. Only an uncontrolled window or none falls back to
  `navigate`/`openWindow`, which boots at `/t/<id>`; the boot path is safe because
  `handleDockReady` opens the routed chat *after* the restore has written the restored
  active panel's path. The web `Notification` and the Electron IPC click were already
  in-page (`openThread` → `navigateTo`).

## Unregistering push

- **Registering for push is reversible, and the reverse has to reach the server.**
  A token outlives the preference and the connection: turning off "System notifications"
  or forgetting a server leaves that server pushing to the device with nothing left in
  the UI to stop it. So `lib/push.ts` pairs `setupPush` with `teardownPush` — `DELETE
  /api/push/register` plus `deleteToken`, skipping the latter when another connected
  server shows the *same* cached token, since a token belongs to the Firebase project
  and revoking it would unsubscribe that server too. The client's "already registered"
  cache is `{token, at}` and re-POSTs weekly, because the server drops rows FCM reports
  dead while `getToken` keeps returning the same string — an unexpiring cache is a
  device that goes dark permanently and says nothing.

## `new Notification()` gaps

- **`new Notification()` is not available everywhere, and push does not cover the gap.**
  Chrome on Android forbids the constructor outright (worker-only), and the server pushes
  *only* while `peers.size === 0` — so the in-page path in `lib/notifications.ts`, which
  fires for a socket still attached from a window nobody is watching, is exactly the case
  push will never reach. It falls back to `registration.showNotification`, whose click the
  worker already routes on `data.sessionId`.
  **Both paths build their options in one place** (`lib/notification-shape.ts`, imported
  by `lib/notifications.ts` and by `sw.ts`), because on Android these are not cosmetic:
  `renotify` with a `tag` is what makes a *replacement* alert rather than swap the text
  in silence (a second permission ask otherwise goes unnoticed); `vibrate` plus a stated
  `silent: false` is the only lever a web caller has on whether Chrome peeks a heads-up
  banner over the lock screen or files the line away quietly; and `requireInteraction`
  keeps the ones the agent is blocked on up (honoured on the desktop, a correct no-op on
  Android). `requireInteraction` is the **blocked** set (`ACTIONABLE`), not the same thing
  as **`actions`**: every event — a finished turn included — carries one "Open" action
  (`NotificationShape.openAction`), because the banner is tappable anyway and the button
  says where the tap goes. The worker's `notificationclick` reads `data.sessionId` for
  both a tap (`event.action === ""`) and the action, so the button needs no routing of its
  own; the desktop shell's own `Notification` is one banner whose click already routes and
  draws no action. `renotify`, `vibrate`, `timestamp` and `actions` are all declared in
  `vite-env.d.ts` — spec'd, shipping, and absent from TS's DOM lib. Whether a notification is *blocking* is
  the server's to say, so `push.send` carries the `ThreadEvent` in `data.event` and the
  worker reads it. What none of it buys, because it is not ours: Android 13+ withholds
  `POST_NOTIFICATIONS` from the installed PWA independently of the site permission, and a
  channel the user has silenced stays silenced.
  **In the desktop shell the OS layer is not the web API at all.** Electron answers both
  permission handlers, and that is still not enough — Chromium hands the notification to
  the OS, which drops it unless the binary is attributable to an installed app (Windows)
  or a notification daemon is reachable (Linux), and both failures are silent: the
  constructor succeeds and nothing is drawn. So `electron/main.cjs` raises Electron's own
  `Notification` over an IPC handler, preload exposes it as `desktop.notify` /
  `desktop.onNotificationClick` (the click focuses the window and tells the renderer
  which thread, which `installDesktopNotifications` routes), and `raiseSystemNotification`
  prefers it with **no permission check** — falling back to the web attempt only when the
  platform answers that it cannot show one at all. Which is also why
  `requestSystemNotifications` returns true there and the enable-notifications offer never
  shows: there is nothing to ask, and a browser-level "denied" must not switch off a
  channel that works regardless.
  The click always lands on the **main** window (reopened if macOS closed it), and the
  tray's thread rows ride the same `notification-click` channel, so there is one routing
  path. A thread popout (`lib/popout.ts`) raises nothing — `notifyThreadEvent` returns early
  there — because the main window holding the same thread would say it twice.

## Backgrounded pages

- **A backgrounded page is not a detached one, and only the page can say which it
  is.** The push above is raised for a turn ending on a thread nobody is watching,
  and an attached socket used to be the whole of that test — which on Android
  means the notification the PWA exists for is the one that never arrives. A
  backgrounded PWA keeps its socket open while its page is frozen, and the
  server's 30s heartbeat cannot tell: the browser answers a ping frame from its
  network stack whether or not the page is running (`index.ts` says so itself),
  so `peers.size` reports a watcher for a page that has stopped. Meanwhile the
  in-page `registration.showNotification` fallback above — the one written for
  exactly this platform — is code in a frozen page and does not run. Neither end
  can see the gap, so the page states it on the way into it: the answerless
  `background` command sets `Peer.background`, and the turn-end gate reads
  `watchers(session)` (peers not in the background) where it read `peers.size`.
  A permission and a question are gated the same way (`BridgeHost.watcherCount`): they
  counted sockets once, so a phone in a pocket was never told that an agent was blocked.
  **Only those gates.** The fan-out, the idle sweep, the quota refresh and
  `attached`/`peerCount` all still count sockets, because a frozen peer is still
  sent everything — the browser hands it over when the page thaws — and a phone
  in a pocket must not have its thread retired under it. It is `freeze`/`resume`
  (Page Lifecycle) and deliberately **not** `visibilitychange`: a merely hidden
  page still runs the handler that raises its own notification, so claiming the
  background there would earn the user two of them, one from each end. The
  handler lives at module scope in `thread-socket.ts` and walks every live
  socket, since a freeze is a property of the page and not of a thread; a
  reconnect landing mid-freeze re-asserts it at `caught_up`. `resume` is the
  other half of the duplicate problem: everything journaled during the freeze is
  delivered in one go the moment the page comes back, the already-pushed
  `turn_ended` included, so `suppressSystemNotifications()` mutes the OS layer
  for five seconds while leaving the in-app toast — which is the right amount of
  saying "while you were away" to somebody now holding the phone. What this does
  not fix, because it is not ours: Android 13+ withholds `POST_NOTIFICATIONS`
  from the installed PWA independently of the site permission, and aggressive
  battery optimisation drops FCM delivery outright — both look identical to a
  bug from inside the app.

## The Android app of client-rust

- **A WebView has no notifications and no push, so the wrapper has them.** The page
  (`client-rust/src/push.rs`) reads `android` from `GET /api/push/config`, has the
  wrapper (`Notices.java`) get a token for that Firebase project, and registers it on
  `/api/push/register` like a browser's. There is no `google-services.json` in the APK: each
  project is a named `FirebaseApp` made at runtime, so one APK serves every harness. Without
  `fcm.android` in `data/config.json` nothing is registered, and Settings, Notifications says so.
- **The message is the one a browser gets**, data only, and `Messages.java` draws it with no page
  running. `android.priority: "high"` in `server/src/push.ts` is what brings it to a sleeping
  phone. There is no collapse key, because FCM keeps only four per device; the notification's own
  tag replaces the last one of its kind on its thread.
- **The kinds the reader turned off are dropped on the phone**, from a copy of the settings the
  wrapper keeps. Turning notifications off, or forgetting a server, also takes the token off it.
- **An alert and the Now Bar are two notifications.** Every channel is made `IMPORTANCE_HIGH` with
  `lockscreenVisibility` PUBLIC, and the alert is a plain HIGH notification with `VISIBILITY_PUBLIC`:
  a promoted ongoing one (Android 16 Live Update) is drawn as a chip and a card and loses its
  heads-up popup. A channel's importance and visibility are fixed when it is made, the system never
  raises the importance, and a deleted channel recreated under the same id returns with the
  settings it had — so the channels are versioned by id (`DONE.high`, `OTHER.high`)
  and the old ids are deleted once, behind a flag in the wrapper's `notices` preferences.
- **Each kind is a channel of its own** (`Notice.Channel`): permission, question, failed turn, finished turn
  and signals, each with its icon, its colour and, for the first three, its own vibration. They are all made
  when the page says what the reader wants (`Notices.channels`), so Android's settings list them before the
  first one comes. The first three were one channel, `NEEDS.high`; they start at the importance the reader
  had left that one at, and it is deleted. A channel's vibration is fixed when it is made too, so another one
  needs another id.
- **A permission or a question fills the screen of a locked phone, and so does a signal's notice that asks
  for it** (`urgent: "1"` in the message, from a Notify step's `fullScreen` or an Ask a person step, unless its `fullScreen` is off; `Urgent.java`, a full-screen intent on
  the same notification). The page asks for it with `urgent` among the kinds it wants, which an older wrapper
  ignores (`notify_urgent`, on by default). Android decides: it opens the screen while the phone is locked or
  its screen is off, and otherwise shows the heads-up. Since Android 14 the reader can take the permission away
  (`canUseFullScreenIntent`), and Settings, Notifications then leads to Android's own switch.
  The screen is an activity in a task of its own and never `MainActivity`, which would put every conversation
  over the lock. It shows one at a time of the urgent notifications that are still there and has no list of its
  own (`Notices.shown`, which reads each message back from its notification's extras). **Later** leaves them all;
  **Remind me** takes one away and brings it again after about 10 minutes (`Again.java`, an inexact alarm that a
  restart of the phone forgets).
- **An alert about a request says what is asked and how to answer it** (`server/src/push-ask.ts`): `ask`
  (`<thread>:<request>`), `askedAt`, `detail`, and `allow`/`deny` only where the agent offers exactly one yes and
  one no for this one time, never for a plan or for a text that was cut to fit. It passes through Firebase like the
  rest of a message. With `details` missing from the kinds the page wants (`notify_details`) the phone shows neither
  the text nor the two buttons.
- **The full screen answers nothing itself.** It asks for the lock, and hands the choice to the page over
  `DaedalusPhone.answer()`; never in the intent, because `MainActivity` is exported and any app could send one.
  The page (`push.rs`, `settle`) posts it only while `/api/pending` still has that request with the same `askedAt`:
  a bridge numbers its requests from `r1` again after a restart, and an old yes must not reach a new command.
- **A request that was answered anywhere leaves the phone.** The live card's message carries every open request
  (`asks`) and when that was read (`at`), so `Notices.settle` drops the ones that are missing and were asked before
  it, reminders included, and only those of the same server (`server`, a derived mark). It rides on the card because
  an older wrapper, or a browser, would show a message of its own kind as a notification. A question the server found
  at the end of a turn is no request, and stays until it is read.
- **The live card is what is at work now, not an event, and the server says it**
  (`server/src/live-card.ts`, `Push.sendLive`, `Notices.bar`, `Bar.java`). It comes through Firebase
  like an alert, because Android stops the page soon after the reader leaves it: a card the page wrote
  stood still on the lock screen. The state is absolute (`""` takes it away), sent on change at most
  every 2 s, and again every 15 minutes while something works; the phone drops one that nobody renewed
  for 40 minutes, and one that is older than what it shows (`at`). One thread says its workflow's or
  plan's `done/total` and the step it is on, or that it needs the reader; several say how many, and
  which one is stuck. A list that is all ticked is not shown as progress. As in an alert, the title is
  the state (`Working`, `Step 2/5`) and the thread's name is the text: a title has one line, and a name
  put there was cut off.
- **Only a token registered with `live: true` is sent the card** (`push_tokens.live`). A browser's
  worker shows every push as a notification, so it must never get one. The app asks only where
  `GET /api/push/config` says `liveCard` and its wrapper has `DaedalusPhone.live()`. The card has one
  tag, so two servers on one phone replace each other's.
- **On the phone the card is one silent ongoing notification** on its own low-importance channel
  (`bar.v1`), requested as an Android 16 Live Update, with no extras of Samsung's.
  On Samsung only while **Developer options, Live notifications for all apps** is on (`promotes`, which
  reads `Settings.Secure` `enable_notification_nowbar_test`): with it off One UI keeps the card out of its
  Now Bar and still draws it always open, with a large one-line title and no way to fold it.
  `android.ongoingActivityNoti.style=1` made One UI 9 draw the app's name in near black on the dark
  card (`#242428` on `#1d1d1d`), and did not get the card into the Now Bar either (next point).
- **One UI 9 has its own gate on the Now Bar, and neither `PROMOTED_ONGOING` nor `style=1` passes it**
  (`NotificationEntry.isPromotedState` in its SystemUI). A `style=1` card needs `allowOngoingActivity=1`
  on the app's `AppSettings` line in `dumpsys notification`, which starts from a list Samsung downloads
  to the phone (Google Maps and FotMob are on it, this app is not) and which only the system may set.
  Without it logcat says `shouldHide() -> true (Reason: Not promoted state)` once the app is left, and
  the card stays an ordinary notification. The app-op `POST_PROMOTED_NOTIFICATIONS` does not change that,
  at `allow` either. A `NowBarItem` in logcat proves nothing: hidden cards get one too. A plain Live
  Update without any Samsung extra does not pass either: sent to an S24 Ultra on One UI 9 it was never
  taken as an ongoing activity, so the list is enforced there (policy `usingAllowList`).
  **That developer switch turns the list off for every app**, and the plain Live Update is then in the Now
  Bar under the app's own name: `shouldHide() -> false (Reason: Keep showing)` on the same phone. While
  the app itself is in front the card is hidden (`Base component package match`), which is meant. Turning
  Developer options off turns the switch off. `automation` needs no switch, but labels the card "Gemini
  Intelligence". `mIsPromotion` is Samsung's advert filter, not this.
- **The page says `background` as soon as it is hidden**, not only when frozen as the PWA does:
  it cannot raise a notification itself, so there is no second one to avoid.
- **A tap carries a path, and the page asks for it** (`DaedalusPhone.opened`), so it is not lost
  while the app is still starting. A message does not name its server: with several, they are asked
  which one has the thread.
