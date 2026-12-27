import type { Look, Press } from "./stage"

/* What each recording of ../capture/record.mjs is cut to and where the camera
   goes, in the recording's own seconds and the app's own pixels. */
export type Clip = { name: string; phone?: boolean; start: number; end: number; looks: Look[]; presses?: Press[] }

export const CLIPS: Clip[] = [
  {
    name: "thread",
    start: 0.15,
    end: 7.75,
    looks: [
      { t: 0.15, x: 715, y: 345, zoom: 1.45 },
      { t: 2.55, x: 715, y: 345, zoom: 1.45 },
      { t: 3.2, x: 600, y: 375, zoom: 1 },
      { t: 4.1, x: 600, y: 375, zoom: 1 },
      { t: 4.8, x: 700, y: 450, zoom: 1.42 },
      { t: 5.4, x: 700, y: 450, zoom: 1.42 },
      { t: 6.2, x: 600, y: 375, zoom: 1 },
    ],
    presses: [{ t: 5.333, x: 440, y: 565 }],
  },
  {
    name: "workflow",
    start: 0,
    end: 5.8,
    looks: [
      { t: 0, x: 600, y: 330, zoom: 1.25 },
      { t: 0.9, x: 600, y: 300, zoom: 1.42 },
      { t: 2.6, x: 600, y: 300, zoom: 1.42 },
      { t: 3.5, x: 600, y: 330, zoom: 1.3 },
    ],
  },
  {
    name: "changes",
    start: 0,
    end: 3.4,
    looks: [
      { t: 0, x: 780, y: 220, zoom: 1.25 },
      { t: 0.8, x: 780, y: 220, zoom: 1.4 },
      { t: 1.3, x: 780, y: 220, zoom: 1.4 },
      { t: 2.2, x: 600, y: 375, zoom: 1 },
    ],
    presses: [{ t: 0.79, x: 1138, y: 168, from: [980, 330] }],
  },
  { name: "pocket", phone: true, start: 1.2, end: 5, looks: [{ t: 0, x: 195, y: 422, zoom: 1 }], presses: [{ t: 2.8, x: 59, y: 397 }] },
  { name: "answer", phone: true, start: 0, end: 4.2, looks: [{ t: 0, x: 195, y: 422, zoom: 1 }] },
]

export const clip = (name: string) => CLIPS.find((c) => c.name === name)!
