/* Renders every video of the landing page into ../src/assets/videos, with the
   first frame of each as its poster (for the film, its title).
   Needs the recordings of ../capture/record.mjs in public/, and ffmpeg.
   Usage: node render.mjs [pattern]. CHROME picks a browser that is installed,
   VIDEO_PUBLIC and VIDEO_OUT other folders, CONCURRENCY fewer tabs on a busy machine. */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join, resolve } from "node:path"

const only = new RegExp(process.argv[2] ?? ".")
const from = resolve(process.env.VIDEO_PUBLIC ?? "public")
const out = resolve(process.env.VIDEO_OUT ?? "../src/assets/videos")
const work = mkdtempSync(join(tmpdir(), "daedalus-video-"))
const browser = process.env.CHROME ? [`--browser-executable=${process.env.CHROME}`, "--chrome-mode=chrome-for-testing"] : []
const remotion = (...args) => execFileSync("npx", ["remotion", ...args], { stdio: ["ignore", "ignore", "inherit"] })
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "inherit" })

const ids = [...["thread", "workflow", "changes", "pocket", "answer"].flatMap((name) => [`${name}-light`, `${name}-dark`]), "film"]
mkdirSync(out, { recursive: true })
try {
  remotion("bundle", "src/index.ts", `--public-dir=${from}`, `--out-dir=${join(work, "bundle")}`)
  for (const id of ids.filter((id) => only.test(id))) {
    const master = join(work, `${id}.mp4`)
    remotion("render", join(work, "bundle"), id, master, "--crf=8", "--image-format=jpeg", "--jpeg-quality=100", "--color-space=bt709", "--muted", `--concurrency=${process.env.CONCURRENCY ?? Math.max(1, availableParallelism() - 2)}`, "--log=error", ...(id === "film" ? [`--scale=${4 / 3}`] : []), ...browser)
    const file = join(out, `${id}.mp4`)
    // Interface text shows compression at once, so quality comes before size. Few reference frames, so that a
    // phone's own decoder keeps up with 120 a second.
    ffmpeg("-i", master, "-an", "-c:v", "libx264", "-preset", "slower", "-tune", "animation", "-crf", "17", "-pix_fmt", "yuv420p",
      "-profile:v", "high", "-refs", "3", "-bf", "2", "-g", "240", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", file)
    ffmpeg("-ss", id === "film" ? "2.2" : "0", "-i", master, "-frames:v", "1", "-quality", "92", join(out, `${id}.webp`))
    console.log(id, `${Math.round(statSync(file).size / 1024)} kB`)
    rmSync(master)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
