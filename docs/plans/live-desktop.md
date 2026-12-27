# Plan: live desktop, our own Skydive, built from Freefall's parts

Status: **proposal, second version (2026-12-24). No product code yet.** The first version wrote
everything ourselves. This one builds on Freefall, whose Windows parts are in Rust and fit our app.
The tests are in `docs/plans/spikes/live-desktop/`. Replaces `docs/plans/desktop-control.md`.
Related: `docs/plans/browser-devtools.md` (the claim this copies), `docs/plans/dictation-providers.md`
(speech to text), `docs/plans/gpui-desktop.md` (the Rust app).

## In short

- **Build the feature inside our Windows app, from Freefall's parts.** Freefall is an open version of
  Skydive (MIT). Its hands are Rust libraries that fit `client-rust/`. Its brain is a program our
  server can run.
- **Our server keeps the keys.** The brain reaches models through the `/gw` relay we already have, so
  any OpenAI-compatible profile works. Tested with our real relay code.
- **We build what Freefall has only on the Mac**: the pill, the shortcut, the tray, the drawings, the
  voice, and the question before a risky step.
- **We add one safety check that all three candidates lack.** When the page moves while the model is
  thinking, they click the wrong thing. In our test the check stopped every wrong click.
- **It will be slower than Skydive**: about 1.2 to 1.7 s to the first action by Freefall's figures,
  against about 0.2 to 0.5 s measured by others. OpenAI's model for this has no public API.
- The server half needs no Rust build. The rest does, and drive `F:` has to be compacted before that
  (0.3 GB free, the rule is 10).

Words used below: the **brain** decides what to do next. The **hands** take the picture, move the mouse
and type. A **frame** is one picture of the screen. A **line** is one step, such as `click 412 88`.

## What Skydive is

A small pill over your desktop, inside the ChatGPT app since 2026-12-14 (Mac) and 2026-12-18 (Windows).
You talk or type. It watches the screen live, draws on it, and moves the mouse and keyboard for you.
The model writes one short line per step and each runs the moment it arrives, so it starts while you
are still talking. Touching the mouse takes over. Esc twice stops it. It asks before it sends or
deletes something. It comes with ChatGPT Pro (not in the EEA, the UK or Switzerland) and Business
Premium.

## The options

| Option | What it is | For us |
|---|---|---|
| **Freefall's parts in our app** | `walidboulanouar/freefall`, MIT. A Python brain, Rust hands for Windows and Linux, a finished Mac app | **Recommended** |
| DeskDive beside our app | `lymvista/DeskDive`, MIT or Apache-2.0. One finished Windows program | **Good for a first try.** Hard to build in: one large crate that needs a C compiler, with its own look and its own keys |
| Freefall's own Windows program | A command line preview: no pill, no voice, and it refuses to use the real mouse | No. We take its parts |
| NOCA | NVIDIA's toolkit for agents alone on a separate computer, Apache-2.0 | **Only for that job**, see its section. No live view, and no way for a person to take over |
| All our own code | The first version of this plan | Dropped. Freefall already has about 14,000 lines of Rust for it |
| `colonelpanic8/freefall` and similar | Clients of OpenAI's real service. Same name, another project | No. They need a paid plan and a private endpoint, and OpenAI's terms forbid reverse engineering |
| Mikuda, open-skydive, cua | Smaller or broader projects | Ideas only |

**Why this reverses `desktop-control.md`.** That plan took Freefall's ideas but not its code or its
Python. On 2026-12-15 that was right: Freefall was brand new and Mac only. It now has Rust parts for
Windows, a written protocol, a check that only our server can use the brain, and support for any
OpenAI-compatible model.

## How Freefall works

1. The app sends pictures of the screen to the brain.
2. The brain gives the newest one to a chat model, with your request and what the last steps did.
3. The model writes lines. Each one is checked and run as soon as it is finished.
4. The brain waits for the screen to react and takes the next picture. When the model says `done`, it
   looks at the newest picture before it believes it.
5. "Scroll down" or "next tab" need no model and run at once.
6. Esc twice stops everything. Touching the mouse or keyboard while it acts stops the task.

It has three ways to work, and they decide how safe it is:

| Mode | What it may do | What the model sees |
|---|---|---|
| Guide | Draws and explains, never acts | The whole screen |
| Background | Acts inside one app, without moving your mouse | That app, and a numbered list of its buttons and fields |
| Drive | Uses the real mouse and keyboard | The whole screen, as a picture only. Or one app, with the list |

With the list, the model writes `press #7`, and the hands look for that button again right before they
press it. Without the list there are only positions, which is where things go wrong.

## What we tested

Everything ran on this PC with a virtual screen or a scripted one. It spent no model quota and never
touched the real Windows desktop.

**The page moves after the picture was taken**

| | Clicks on the wrong thing |
|---|---|
| NOCA, after a person scrolled | 6 of 6 |
| DeskDive 0.4.2, after a list moved by one row | 5 of 5: Delete instead of Open |
| Freefall, line within 1.5 s of the picture | 40 of 40 |
| Freefall, line later than that | 0 of 20, refused |
| Freefall with a model as its checker | 9 of 60 when the checker answers in 0.3 s, 3 of 60 in 0.8 s |
| **Freefall, and the app compares the picture first** | **0 of 60** |

A fast model answers inside those 1.5 s, so this is the normal case and not a rare one.

**Freefall's brain behind our server** (`brain.sh`)

- It starts in 0.6 to 1.8 s and needs about 40 MB of memory and 57 MB of disk.
- It adds 8 to 27 ms per step with a relay in between, more when the PC is busy. Our real `/gw` relay adds
  about 10 ms to that.
- It refuses an app that did not come through our relay, and any web page.
- It knows one local address and one local key. The provider saw the profile's real key.
- Stop works: at most one more line arrives, and the model call ends about 10 ms later. **Except while
  the model has not written anything yet.** Then our relay lets the provider finish, and it is billed.
  That is a bug of ours, it affects every agent today, and it is TASK-87.
- With the whole screen shared and Freefall's offline checker, it asked before typing, before closing a
  window, and when the request said "delete". It did **not** ask before a click on a Delete button when
  the request did not mention deleting.

**The other two programs**

- Freefall's Linux program, which shares its core with the Windows one, connected, sent a picture and
  refused a line its mode does not allow. It cannot click outside Drive, which it refuses.
- DeskDive takes a picture in 74 ms and lands a click in 43 ms. It pauses itself after three clicks that
  change nothing, which is worth copying.

**Not tested yet**: compiling Freefall's Rust parts into our app (we compared the library lists, nothing
more), anything on real Windows, and any real model.

**Which model.** Freefall's own test: Claude Haiku 5.5 and GPT-6 Luna each finished 26 of 30 tasks in 3.4
and 3.8 s, for about $0.0013 a task, and asked every time they should have. Gemini 3.1 Flash Lite
finished 20 and once deleted a report without asking. Haiku 5.5 is the first default.

## What we take, and what we build

| Skydive | Freefall gives us | We build | Phase |
|---|---|---|---|
| Pill over every app | Only in its Mac app | A small window, always on top, with the look of our assistant | 2 |
| Shortcut from anywhere, tray icon | Only on the Mac | Both, and the app stays running in the tray | 2 |
| Watches the screen | Yes, in Rust. Password managers are blacked out | The connection to our server | 2 |
| Circles, arrows and labels | The brain writes them. Windows cannot show them yet | A see-through window that lets clicks pass | 2 |
| Typed requests, common commands without a model | Yes | A text field in the pill | 2 |
| Acts in one app | Yes, tested by its authors on a Windows test machine | The question on the pill | 3 |
| Real mouse and keyboard | Written, but its program refuses to use it yet | The guard below, and starting programs | 4 |
| Take over by touching the mouse | Yes while it acts, not while it thinks | Both, and a way to continue after | 4 |
| Esc twice, and Stop | Yes | A button on the pill | 3 |
| Asks before it sends or deletes | The brain asks. The Windows program always answers no | Allow and Deny on the pill | 3 |
| A limit on use | A limit of steps and time per task | A money limit per session | 4 |
| Voice | The brain can listen. The Windows program has no microphone | A recorder, using our transcription lane | 5 |
| Starts before you finish talking | No. It only starts writing down your words early | Nothing at first | later |
| Reacts in under half a second | Only for common commands | A live model, if it proves better | 7 |

Two things we would have that Skydive does not: any model you choose, and working inside one app while
you keep using your mouse in another.

## How it fits together

```
  YOUR PC (client-rust)                 OUR SERVER                                   PROVIDER

  pill, drawings, voice
        |
  Freefall's Rust hands  <--/desk-->  relay  <-->  Freefall's brain  -->  /gw relay  -->  model
  + our guard              socket     adds the     its own process,       real key,
                                      proof        pinned version         cost counted
                                                        ^
                       agent threads --> builtin:desktop '   (phase 6)
```

- **The app** opens one socket to our server, with the same token as the others. It never sees a
  provider key or the brain's token.
- **The relay** adds the proof that the brain asks for and passes everything else on untouched. One PC at
  a time; the newest wins, like the browser's claim.
- **The brain** runs only while a PC is connected. Changing the model restarts it.
- **Freefall's protocol is the seam.** Its authors are moving the brain to Rust. The safety rules and the
  line reader exist, a few cases behind the Python ones. When theirs is ready, or if we write our own,
  only that box changes.
- **Stop does not need the network.** The hooks that see Esc and your mouse are in the app.

### The guard

It runs in our app, right before a line moves the mouse or types. The brain's own checks run first. The
guard can only make things stricter.

1. **Is it still there?** The area around the target is compared with the frame the line came from. If
   it differs, the line is refused and the brain looks again. Our test used a simple version, same picture
   or not. The real one must let small changes pass, such as a blinking cursor.
2. **What is it?** With the whole screen shared, Windows tells us the name of the button or field at that
   point. A password field is refused. Send, delete, pay and the like ask on the pill. Without this step
   every typed line has to ask, because Freefall cannot tell which field it would land in.
3. **Did you touch anything?** Your own mouse or keyboard always wins.

## What changes in our code

**Server** (TypeScript, no Rust build)

- `server/src/desk/`, new: installs the pinned brain on first use, starts and stops it, and relays the
  app's socket. The brain needs Python 3.11 or newer, and only when this feature is on.
- `server/src/gateway-shim.ts`: an address of its own for the brain, so its calls are counted. A plain
  profile address is not counted today. TASK-87 is fixed here too.
- `server/src/side-models.ts`: two choices in Settings, the model that plans (it must read pictures) and
  the model that checks.
- `server/src/protocol.ts:764`: a new `who`, `desk`, so its cost shows up with the rest.
- `server/src/index.ts`: the `/desk` socket.
- The log keeps your requests and the lines that ran. Pictures, sound and typed text are never stored.

**Windows app** (Rust)

- `client-rust/vendor/`: copies of `freefall-protocol`, `freefall-client-core` and `freefall-windows` at
  one commit, with the MIT notice, beside the GPUI copies already there. We use our own socket in place
  of theirs, so no new library comes in.
- Our changes to the copies, kept small and offered back to Freefall: keep each frame's picture for the
  guard, ask the pill where it now always answers no, read the focused field when the whole screen is
  shared, start programs, and say which part of the screen changed.
- New code: the pill, the drawing window, the tray icon, the shortcut and a settings page. GPUI popups are
  already always on top. Letting clicks through needs extra window styles (`gpui-fast-windows`,
  `popup_host/panel.rs`), and `SetWindowDisplayAffinity` keeps our own windows out of the pictures.
- `client-rust/src/voice.rs`: a recorder. Today the desktop build says "This app cannot record yet."
- `client-rust/src/main.rs:143`: the app quits with its last window. It has to stay in the tray.

**Web client**: the two model choices, the install button and the state, in Settings.

## NOCA, for agents that work alone

We use one part of it, the computer controller, a small web service on the computer being driven. On our
virtual screen a click landed in 15 to 19 ms and a picture took 53 to 63 ms, so it is fast enough.

- One adapter file speaks to it. A frame is its `state_id`, lines are its `actions`, and the tool call's id
  is its `idempotency_key`, so a lost answer never clicks twice.
- The adapter compares the picture before a click, because NOCA does not. It sends long batches in small
  pieces, because NOCA finishes a request even after we hang up.
- The address, certificate and token stay on our server.
- **Never on the PC you are using**, where nothing would stop it. Never its terminal controller, which is a
  remote shell. Never its Windows package inside our installer: it is 82 MB, and NVIDIA's own review lists
  a GPLv3 part in it.

## Phases

**0. Try it, no code.** Run DeskDive on your PC for a few minutes with one of your keys, in the mode that
confirms every step. It shows what a public model feels like. The program is not signed and it works on
the real desktop, so it needs a yes first. *Done when you know whether 1 to 2 s per step is good enough.*

**1. The server half, no Rust build.** TASK-87 first, then the brain, the relay, the model choices and the
cost. *Done when the scripted app in `brain.mjs` passes through the real server, and a real model
finishes 8 of 10 small tasks on a virtual screen, with a small script as the hands.*

**2. Guide.** The pill, the shortcut, the tray, the screen, the drawings and typed requests. It never
acts. *Done when you ask "where do I change the mouse speed?" and it circles the right thing.*

**3. One app.** It acts inside the app you pick and asks on the pill. Your mouse stays yours. *Done when
the ten tasks pass in Notepad, Explorer and a browser while you work in another window.*

**4. The whole screen.** The real mouse and keyboard, with the guard, takeover and the money limit. *Done
when the ten tasks pass, scrolling under it never causes a wrong click in 30 tries, and touching the
mouse stops it every time, also while it is thinking.*

**5. Voice.** Hold the shortcut, speak, let go. The words come from the transcription lane we have. *Done
when a spoken task works in English and in Arabic.*

**6. Agents.** Threads get `builtin:desktop`: look, act, stop. On your PC the calls go through the same
brain, guard and pill, and only while the PC is unlocked and you are there. For an agent that works alone,
the same tools reach NOCA on a separate desktop. That half can start any time. *Done when a thread
finishes a ten-step task, and pausing the thread stops the next step.*

**7. A live model.** Freefall can already use Gemini Live. Our relay has to learn sockets first, so that
the key stays on the server. Gemini takes one picture a second and aims badly without the list of names,
so it may not win. *Done when it is clearly faster than phase 5 on the same tasks, or dropped with the
numbers written here.*

Phase 0, phase 1 and the NOCA half of phase 6 need no Rust build. The others do.

## Tests

- **`brain.sh`** stays as the check for every new Freefall version, before we move the pinned commit.
- **Relay**: a wrong token, a second PC, a brain that dies, a Stop before the first word.
- **Hands**: Freefall's own tests for the copied parts, plus the guard with a fake screen: the page moved,
  only a cursor blinked, a password field, a Delete button.
- **On Windows**: `daedalus-client.exe --desk-check` opens a test window and tries capture, a click, Esc
  twice and the drawing window on the real machine.
- **The ten tasks**, timed, on every change of the model or of the pinned commit.

## Risks

- **Freefall is nine days old** and mostly one person's work, with about 2,500 open issues. We pin one
  commit, keep our own copy of the Rust parts, and can replace the brain without touching the app.
- **Its real mouse mode is unproven.** Its authors write that the fixes for it have not run on a real
  Windows desktop yet. That is why phase 3 comes before phase 4.
- **It may feel slow.** Phase 0 answers that before we write anything.
- **Text on the screen can give orders.** A web page can say "ignore the user". The checks are code, not
  the model's promise, and Drive says so when you switch it on.
- **Antivirus.** Hooks and injected input look like a keylogger. The installer needs a real signature.
- **Your screen goes to a model provider.** The pill names the company, shows when it is on, and sends
  nothing when it is off.
- **Look-alikes.** `pip install freefall` is an unrelated physics package, and there are copies of the repo
  with no clear licence. We install only from the official repo at the pinned commit.
- **Drive `F:` is full.** No Rust build can run until it is compacted.

## Open questions

1. May I run DeskDive on your Windows desktop for phase 0? Phase 1 does not depend on it.
2. Is a Python program on the server fine while the feature is on? Proposed: yes, until the Rust brain is
   ready. Writing our own instead means redoing about 7,000 lines of planning and safety rules.
3. Phase 1 ends with a real model. May it spend a little quota? By Freefall's numbers, ten tasks cost a
   few cents at most.

## Sources

- Freefall at `1a30925` (v0.3.1): `clients/` for the Rust parts, `src/freefall/server/dispatch.py` for the
  1.5 s rule, `clients/windows/README.md` for what Windows lacks, `BENCHMARKS.md` for the numbers.
- DeskDive v0.4.2: the official Linux build, and its source at the same tag.
- NOCA at `0807956`, and its paper, arXiv 2612.29645.
- Skydive: OpenAI's announcement, help pages and system card. Decompiled code was not used.
- Our tests: `noca.sh`, `deskdive.sh` and `brain.sh` in `docs/plans/spikes/live-desktop/`. The test with our
  real `/gw` relay was a one-off against the test database and is not kept.
