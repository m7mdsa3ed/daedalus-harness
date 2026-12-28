import { Composition } from "remotion"

import { CLIPS } from "./clips"
import { FILM_SECONDS, Film } from "./film"
import { Fill, Recording, type Mode } from "./stage"

const FPS = 120
const SIZE = { desktop: { width: 1920, height: 1200 }, phone: { width: 900, height: 1948 } }

export function Root() {
  return (
    <>
      {CLIPS.flatMap(({ name, phone, start, end, looks, presses }) =>
        (["light", "dark"] as Mode[]).map((mode) => {
          const size = phone ? SIZE.phone : SIZE.desktop
          const Clip = () => (
            <Fill color={mode === "dark" ? "#0a0a0a" : "#ffffff"}>
              <Recording name={name} mode={mode} looks={looks} presses={presses} start={start} phone={phone} {...size} />
            </Fill>
          )
          return <Composition key={name + mode} id={`${name}-${mode}`} component={Clip} durationInFrames={Math.floor((end - start) * FPS)} fps={FPS} {...size} />
        })
      )}
      <Composition id="film" component={Film} durationInFrames={Math.round(FILM_SECONDS * FPS)} fps={FPS} width={1920} height={1080} />
    </>
  )
}
