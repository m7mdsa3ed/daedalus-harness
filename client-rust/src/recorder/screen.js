// Recording the screen, and watching, cutting and muting what was recorded. The web app runs this in its own page,
// and the Windows and Android apps in pages of their own (`edge.rs`, `droid.rs`), so it asks for nothing but a browser.

const once = (node, type) => new Promise((done, fail) => {
  const off = () => { node.removeEventListener(type, good); node.removeEventListener("error", bad) }
  const good = () => { off(); done() }
  const bad = () => { off(); fail(new Error("The recording could not be read.")) }
  node.addEventListener(type, good)
  node.addEventListener("error", bad)
})
// What a recorder wrote says no length until its end was looked for.
async function length(video) {
  if (video.readyState < 1) await once(video, "loadedmetadata")
  if (!Number.isFinite(video.duration)) {
    await new Promise((done) => {
      const told = () => { if (Number.isFinite(video.duration)) end() }
      const end = () => { clearTimeout(late); video.removeEventListener("durationchange", told); done() }
      const late = setTimeout(end, 3000)
      video.addEventListener("durationchange", told)
      video.currentTime = 1e101
    })
    video.currentTime = 0
  }
  return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined
}
const clips = new Map()
let last = 0
export function clip_open(blob) {
  const node = document.createElement("video"), url = URL.createObjectURL(blob)
  node.controls = node.playsInline = true
  node.style.background = "black"
  node.src = url
  // A hair short of solid: under a solid one Chrome leaves out the canvas, and more of it than the film covers.
  Object.assign(node.style, { opacity: "0.999", position: "fixed", visibility: "hidden", zIndex: "1" })
  document.body.append(node)
  const id = ++last, held = { node, url, from: 0, to: Infinity }
  clips.set(id, held)
  // Only what is kept is played, so what is watched is what is made.
  node.addEventListener("timeupdate", () => {
    if (node.paused || node.currentTime < held.to - 0.05) return
    node.pause()
    node.currentTime = held.from
  })
  node.addEventListener("play", () => {
    if (node.currentTime < held.from || node.currentTime >= held.to - 0.05) node.currentTime = held.from
  })
  return id
}
export function clip_place(id, x, y, w, h, shown) {
  const node = clips.get(id)?.node
  if (node) Object.assign(node.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px", visibility: shown ? "visible" : "hidden" })
}
export function clip_close(id) {
  const held = clips.get(id)
  if (!held) return
  held.node.remove()
  URL.revokeObjectURL(held.url)
  clips.delete(id)
}
export async function clip_long(id) {
  const node = clips.get(id)?.node
  const long = node && (await length(node))
  node?.play().catch(() => {})
  return long
}
export const clip_keep = (id, from, to) => void Object.assign(clips.get(id) ?? {}, { from, to })
export function clip_seek(id, at) {
  const node = clips.get(id)?.node
  if (!node) return
  node.pause()
  node.currentTime = at
}
export function clip_mute(id, on) { const node = clips.get(id)?.node; if (node) node.muted = on }
export const clip_pause = (id) => clips.get(id)?.node.pause()
// A clip is changed by playing what is kept of it to a recorder.
let work
export const clip_can = () => typeof MediaRecorder !== "undefined" && ("captureStream" in HTMLVideoElement.prototype || "mozCaptureStream" in HTMLVideoElement.prototype)
export const clip_part = () => work?.part ?? 0
export const clip_cancel = () => { if (work) work.over = true }
export async function clip_edit(blob, from, to, mute, bits) {
  const mine = (work = { part: 0, over: false })
  const url = URL.createObjectURL(blob), video = document.createElement("video")
  Object.assign(video, { playsInline: true, preload: "auto", muted: mute, src: url })
  let sound, recorder, tracks = []
  try {
    await length(video)
    video.currentTime = from
    while (video.seeking) await once(video, "seeked")
    tracks = (video.captureStream ?? video.mozCaptureStream).call(video).getVideoTracks()
    if (!mute) {
      // Through a graph of its own, which also keeps it off the speakers.
      sound = new AudioContext()
      await sound.resume()
      const sink = sound.createMediaStreamDestination()
      sound.createMediaElementSource(video).connect(sink)
      tracks = [...tracks, ...sink.stream.getAudioTracks()]
    }
    recorder = new MediaRecorder(new MediaStream(tracks), { videoBitsPerSecond: bits, ...(MediaRecorder.isTypeSupported(blob.type) && { mimeType: blob.type }) })
    const pieces = []
    recorder.ondataavailable = (e) => { if (e.data.size) pieces.push(e.data) }
    const stopped = new Promise((done) => { recorder.onstop = done })
    recorder.start(1000)
    await video.play()
    await new Promise((done) => {
      const beat = setInterval(() => {
        mine.part = Math.min(1, Math.max(0, (video.currentTime - from) / Math.max(0.001, to - from)))
        if (!mine.over && video.currentTime < to && !video.ended) return
        clearInterval(beat)
        done()
      }, 100)
    })
    video.pause()
    if (recorder.state !== "inactive") recorder.stop()
    await stopped
    if (mine.over) return
    if (!pieces.length) throw new Error("Nothing was recorded.")
    return new Blob(pieces, { type: recorder.mimeType.split(";")[0] || "video/webm" })
  } finally {
    if (recorder && recorder.state !== "inactive") recorder.stop()
    tracks.forEach((t) => t.stop())
    sound?.close().catch(() => {})
    video.pause()
    video.removeAttribute("src")
    video.load()
    URL.revokeObjectURL(url)
    if (work === mine) work = undefined
  }
}

let take
export const screen_can = () => isSecureContext && !!navigator.mediaDevices?.getDisplayMedia && typeof MediaRecorder !== "undefined"
// The Android app records by itself (`Screen.java`): a WebView has no way to be shown the screen.
const phone = () => (globalThis.DaedalusPhone?.capture ? globalThis.DaedalusPhone : undefined)
export const screen_phone = () => !!phone()
async function share(asked) {
  try {
    // This app's own tab is left out otherwise.
    return await navigator.mediaDevices.getDisplayMedia({ selfBrowserSurface: "include", ...asked })
  } catch (e) {
    // The same name for a reader who thought better of it and for a system that does not let the browser look.
    if (e.name === "AbortError" || (e.name === "NotAllowedError" && !/system/i.test(e.message))) return
    throw e
  }
}
const end = (stream) => stream.getTracks().forEach((t) => t.stop())
export async function screen_shot() {
  let controller
  try {
    // The tab that is looked at stays behind this one.
    controller = new CaptureController()
    controller.setFocusBehavior("no-focus-change")
  } catch { controller = undefined }
  const stream = await share({ video: true, ...(controller && { controller }) })
  if (!stream) return
  const video = document.createElement("video")
  try {
    video.muted = true
    video.srcObject = stream
    await video.play()
    // The browser's own panel is still on its way out of the picture.
    await new Promise((done) => setTimeout(done, 400))
    const paper = document.createElement("canvas")
    paper.width = video.videoWidth
    paper.height = video.videoHeight
    paper.getContext("2d").drawImage(video, 0, 0)
    const blob = await new Promise((done) => paper.toBlob(done, "image/png"))
    if (!blob) throw new Error("The browser gave no picture.")
    return new Uint8Array(await blob.arrayBuffer())
  } finally {
    end(stream)
    video.srcObject = null
  }
}
export async function screen_record(bits, fps, audio, most) {
  if (take) throw new Error("The screen is being recorded already.")
  if (phone()) return phone_record(bits, audio, most)
  const mine = (take = { pieces: [], size: 0, full: false })
  let stream
  try {
    stream = await share({ video: { frameRate: fps }, audio })
    if (!stream) { take = undefined; return false }
    const own = (mine.recorder = new MediaRecorder(stream, { videoBitsPerSecond: bits }))
    own.ondataavailable = (e) => {
      if (!e.data.size) return
      mine.pieces.push(e.data)
      mine.size += e.data.size
      if (mine.size >= most && own.state === "recording") { mine.full = true; own.stop() }
    }
    mine.ended = new Promise((done) => { own.onstop = () => { end(stream); done() } })
    // The browser's own key ends what is shared, and not the recorder.
    stream.getVideoTracks()[0]?.addEventListener("ended", () => { if (own.state !== "inactive") own.stop() })
    own.start(1000)
    return true
  } catch (e) {
    if (stream) end(stream)
    take = undefined
    throw e
  }
}
function phone_record(bits, audio, most) {
  const mine = (take = { phone: phone(), full: false })
  return new Promise((done, fail) => {
    let over, began = false
    mine.ended = new Promise((end) => { over = end })
    globalThis.daedalusCapture = async (what, said, full) => {
      if (what === "began") {
        began = true
        return done(true)
      }
      if (!began) {
        if (take === mine) take = undefined
        return what === "failed" ? fail(new Error(said)) : done(false)
      }
      mine.full = !!full
      if (what === "failed") mine.trouble = said
      // The app keeps the film as a file, which its own server hands to the page.
      if (what === "ended" && said) {
        try {
          const answer = await fetch(said)
          if (!answer.ok) throw new Error(`The app could not hand over the recording (${answer.status}).`)
          mine.film = new Blob([await answer.blob()], { type: "video/mp4" })
        } catch (e) { mine.trouble = e.message }
      }
      over()
    }
    mine.phone.capture(bits, audio, most)
  })
}
export const screen_halt = () => {
  if (take?.phone) return take.phone.haltCapture()
  if (take?.recorder && take.recorder.state !== "inactive") take.recorder.stop()
}
export const screen_size = () => take?.phone?.captureSize() ?? take?.size ?? 0
export async function screen_taken() {
  const mine = take
  await mine?.ended
  take = undefined
  if (mine?.trouble) throw new Error(mine.trouble)
  if (mine?.phone) return [mine.film, mine.full]
  const type = mine?.recorder.mimeType.split(";")[0] || "video/webm"
  return [mine?.pieces.length ? new Blob(mine.pieces, { type }) : undefined, !!mine?.full]
}
