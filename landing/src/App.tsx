import { useRef, useState, type CSSProperties, type ReactNode } from "react"
import { Tabs as Choice } from "@base-ui/react/tabs"
import { Check, Copy, Moon, Play, Sun } from "lucide-react"

import { Display, DISPLAY } from "@/components/computer"
import { Logo } from "@/components/logo"
import { Ring } from "@/components/ring"
import { Clip, Room, Shot, video } from "@/components/shot"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AGENTS, FEATURES } from "@/lib/features"
import { useReveal } from "@/lib/motion"
import { REPOSITORY_URL } from "@/lib/site"
import { useTheme } from "@/lib/theme"
import { cn } from "@/lib/utils"

const LINKS = [
  { href: "#features", label: "Features" },
  { href: "#film", label: "Film" },
  { href: "#agents", label: "Agents" },
  { href: "#install", label: "Install" },
]

/** The page's one pair of margins. */
const PAGE = "mx-auto w-full max-w-[1760px] px-5 md:px-10"
const nth = (n: number) => ({ "--n": n }) as CSSProperties

function Header() {
  const { dark, toggle } = useTheme()
  return (
    <header className="sticky top-0 z-20 bg-background">
      <div className={cn(PAGE, "flex h-16 items-center justify-between gap-4")}>
        <a href="#top" className="flex items-center gap-2.5 text-lg font-bold tracking-tight [font-stretch:112%]">
          <Logo className="size-7" /> Daedalus
        </a>
        <nav aria-label="Main" className="flex items-center gap-1">
          {LINKS.map((link) => (
            <Button key={link.href} variant="ghost" nativeButton={false} render={<a href={link.href} />} className="hidden md:inline-flex">
              {link.label}
            </Button>
          ))}
          <Button variant="ghost" size="icon" onClick={toggle} aria-label={dark ? "Use the light theme" : "Use the dark theme"}>
            {dark ? <Sun aria-hidden /> : <Moon aria-hidden />}
          </Button>
          <Button nativeButton={false} render={<a href="#install" />}>Get started</Button>
        </nav>
      </div>
    </header>
  )
}

/** A screen of one colour, with the ring behind what stands on it. */
function Chapter({ id, field, ring, children }: { id?: string; field: string; ring: string; children: ReactNode }) {
  return (
    <>
      <span id={id} aria-hidden className="block" />
      <section data-chapter className={cn("chapter", field)}>
        <span data-reveal="turn" className={cn("pointer-events-none absolute", ring)}><Ring className="size-full" /></span>
        <div className={cn(PAGE, "relative flex min-h-0 flex-1 flex-col py-7 md:py-10")}>{children}</div>
      </section>
    </>
  )
}

function Words({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <h2 data-reveal="up" className="title text-balance">{title}</h2>
      <p data-reveal="up" style={nth(1)} className="lead mt-4 max-w-[40ch] md:mt-6">{children}</p>
    </div>
  )
}

function Hero() {
  return (
    <Chapter field="bg-sea text-white" ring="top-[24%] left-1/2 h-[118%] aspect-square -translate-x-1/2 text-[#0d3fd0]">
      <div className="text-center">
        <h1 data-reveal="up" className="headline text-balance">Your agents, your machine</h1>
        <p data-reveal="up" style={nth(1)} className="lead mx-auto mt-4 max-w-[58ch] text-balance md:mt-5">
          Daedalus runs Claude Code, Codex, OpenCode and any ACP agent on a server you own. Follow them from desktop, browser or phone.
        </p>
        <div data-reveal="up" style={nth(2)} className="mt-5 md:mt-6">
          <Button size="lg" nativeButton={false} render={<a href="#install" />} className="h-12 bg-white px-7 text-base text-night hover:bg-sun">Install the server</Button>
        </div>
      </div>
      <div data-reveal="stand" className="mt-6 flex min-h-0 flex-1 items-end justify-center gap-[2%] md:mt-8">
        <Room className="h-full w-full md:w-[74%] md:items-end!">
          <Clip name="thread" still="app-thread" alt="A person asks for a login bug to be fixed. The agent finds the cause, edits two lines, asks to run the tests and reports that all 18 pass." />
        </Room>
        <Room className="h-[88%] w-[17%] items-end! max-md:hidden">
          <Shot kind="phone" name="phone-inbox" alt="The same request on a phone, waiting to be allowed or denied" />
        </Room>
      </div>
    </Chapter>
  )
}

function Pocket() {
  return (
    <Chapter id="features" field="bg-sun text-night" ring="top-1/2 left-[70%] h-[88%] aspect-square -translate-1/2 text-[#f5b800] [--turn:-90deg] max-lg:top-[72%] max-lg:left-1/2 max-lg:h-[70%]">
      <div className="grid min-h-0 flex-1 gap-6 max-lg:grid-rows-[auto_1fr] lg:grid-cols-[1.15fr_1fr] lg:gap-12">
        <Words title="Say yes from your pocket" className="lg:self-center">
          When an agent needs a yes, your phone gets a push. Requests from every project wait in one inbox.
        </Words>
        <div data-reveal="stand" className="grid min-h-0">
          <Room><Clip kind="phone" name="pocket" still="phone-inbox" alt="A request to run the tests arrives in the inbox on a phone and is allowed with one tap." /></Room>
        </div>
      </div>
    </Chapter>
  )
}

function Lead() {
  return (
    <Chapter field="bg-pine text-white" ring="top-[34%] left-1/2 h-[105%] aspect-square -translate-x-1/2 text-[#0d6b55] [--turn:180deg]">
      <div className="flex flex-col gap-x-12 lg:flex-row lg:items-end lg:justify-between">
        <h2 data-reveal="up" className="title max-w-[13ch] text-balance">Let one agent lead the others</h2>
        <p data-reveal="up" style={nth(1)} className="lead mt-4 max-w-[42ch]">
          Hand work to a subagent, ask another agent, or run a workflow. Every step is a real thread you can open, follow and stop.
        </p>
      </div>
      <div data-reveal="stand" className="mt-6 grid min-h-0 flex-1 md:mt-8">
        <Room><Clip name="workflow" still="app-workflow" alt="A workflow lists 38 API routes, audits three groups of them side by side, and reports two routes without a permission check." /></Room>
      </div>
    </Chapter>
  )
}

function Keep() {
  return (
    <Chapter field="bg-sky text-night" ring="top-1/2 left-[31%] h-[96%] aspect-square -translate-1/2 text-[#9cc6f7] [--turn:90deg] max-lg:top-[70%] max-lg:left-1/2 max-lg:h-[70%]">
      <div className="grid min-h-0 flex-1 gap-6 max-lg:grid-rows-[auto_1fr] lg:grid-cols-[1.9fr_1fr] lg:gap-12">
        <Words title="Keep what you like" className="lg:order-2 lg:self-center">
          Git measures what each turn changed. Stage a hunk, discard it, or put the whole turn back.
        </Words>
        <div data-reveal="stand" className="grid min-h-0">
          <Room><Clip name="changes" still="app-changes" alt="The changes of a turn as a diff. One hunk is staged with a click." /></Room>
        </div>
      </div>
    </Chapter>
  )
}

function Read() {
  return (
    <Chapter field="bg-coral text-night" ring="top-1/2 left-[64%] h-[92%] aspect-square -translate-1/2 text-[#f7663f] max-lg:top-[72%] max-lg:left-1/2 max-lg:h-[70%]">
      <div className="grid min-h-0 flex-1 gap-6 max-lg:grid-rows-[auto_1fr] lg:grid-cols-[1fr_1.75fr] lg:gap-10">
        <Words title="Answers at a glance" className="lg:self-center">
          An agent can draw its answer as figures, charts, tables and forms, right in the thread.
        </Words>
        <div data-reveal="stand" className="flex min-h-0 items-center justify-center gap-[3%]">
          <Room className="h-full w-[76%] max-lg:hidden"><Shot name="app-answer" alt="An answer about build times on a laptop, with three figures and a bar chart" /></Room>
          <Room className="h-full w-full lg:h-[86%] lg:w-[21%]"><Clip kind="phone" name="answer" still="phone-answer" alt="On a phone, an agent answers where the build time goes with figures and a bar chart." /></Room>
        </div>
      </div>
    </Chapter>
  )
}

function Film() {
  const player = useRef<HTMLVideoElement>(null)
  const [started, setStarted] = useState(false)
  const play = () => {
    setStarted(true)
    void player.current!.play()
    player.current!.focus()
  }
  return (
    <section id="film" className="relative z-10 flex h-[calc(100svh-4rem)] min-h-144 flex-col bg-night text-white">
      <div className={cn(PAGE, "flex min-h-0 flex-1 flex-col items-center py-8 md:py-12")}>
        <h2 data-reveal="up" className="title text-center text-balance">See it in one short film</h2>
        <div data-reveal="stand" className="mt-6 grid min-h-0 w-full flex-1 md:mt-10">
          <Room>
            <div data-ui className="relative shrink-0" style={{ width: `min(100cqw, calc(100cqh * ${DISPLAY}))` }}>
              <Display>
                <video ref={player} src={video("film.mp4")} poster={video("film.webp")} width={1920} height={1080} controls={started} muted playsInline preload="none" aria-label="A short film without sound: a request, an approval on a phone, a workflow and the finished change" className="block h-auto w-full" />
                {!started && (
                  <button type="button" onClick={play} className="group absolute inset-0 grid cursor-pointer place-items-end p-[4%] outline-none">
                    <span className="flex h-12 items-center gap-2.5 rounded-full bg-white px-6 text-base font-bold text-night transition-transform duration-200 group-hover:scale-105 group-focus-visible:ring-4 group-focus-visible:ring-sun group-active:scale-95">
                      <Play aria-hidden className="size-4 fill-current" /> Play
                    </span>
                  </button>
                )}
              </Display>
            </div>
          </Room>
        </div>
      </div>
    </section>
  )
}

const DESK = [
  { id: "home", label: "Home", shot: "app-home", text: "What needs you, what is running, and a box to start the next thing.", alt: "The home page with a message box, shortcuts and the threads to pick up" },
  { id: "signals", label: "Signals", shot: "app-signal", text: "Work that starts on a pull request, a webhook or a schedule, and can wait days for a person.", alt: "A signal that reviews pull requests, drawn as connected steps" },
  { id: "ide", label: "Editor", shot: "app-ide", text: "Files, search and source control beside the thread that is changing them.", alt: "A thread with the editor panel open beside it" },
  { id: "board", label: "Board", shot: "app-board", text: "Start a thread from a card, and watch the agent tick off its plan on it.", alt: "A task board with cards to do, in progress and blocked" },
  { id: "details", label: "Details", shot: "app-details", text: "What a thread changed and how much context it has used.", alt: "A thread with its details panel" },
]

/** The page's one thing to try: pick a part of the app and it is on the laptop. */
function Desk() {
  return (
    <section className="flex min-h-[calc(100svh-4rem)] flex-col">
      <Choice.Root defaultValue="home" orientation="vertical" className={cn(PAGE, "grid flex-1 gap-8 py-16 lg:grid-cols-[1fr_2.1fr] lg:items-center lg:gap-14 lg:py-12")}>
        <div className="min-w-0">
          <h2 data-reveal="up" className="title text-balance">Everything in one app</h2>
          <Choice.List data-reveal="up" style={nth(1)} className="mt-6 flex flex-wrap gap-x-6 lg:mt-10 lg:flex-col lg:items-start">
            {DESK.map((part) => (
              <Choice.Tab key={part.id} value={part.id} className="name group flex shrink-0 cursor-pointer items-center gap-3 rounded-md py-1.5 text-muted-foreground transition-colors duration-200 outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring data-active:text-foreground">
                <Ring weight={11} className="size-[0.62em] scale-0 text-sea transition-transform duration-300 ease-(--ease-emphasized) group-data-active:scale-100 max-lg:hidden dark:text-sun" />
                <span className="transition-transform duration-300 ease-(--ease-emphasized) lg:-translate-x-[calc(0.62em+0.75rem)] lg:group-data-active:translate-x-0">{part.label}</span>
              </Choice.Tab>
            ))}
          </Choice.List>
        </div>
        <div data-reveal="stand" className="min-w-0">
          {DESK.map((part) => (
            <Choice.Panel key={part.id} value={part.id} className="outline-none motion-safe:animate-in motion-safe:duration-500 motion-safe:fade-in-0 motion-safe:zoom-in-[0.97]">
              <Room className="aspect-[1.74] max-h-[66svh] w-full"><Shot name={part.shot} alt={part.alt} /></Room>
              <p className="lead mx-auto mt-6 max-w-[52ch] text-center text-balance">{part.text}</p>
            </Choice.Panel>
          ))}
        </div>
      </Choice.Root>
    </section>
  )
}

const FIELDS = ["bg-sea text-white", "bg-sun text-night", "bg-pine text-white", "bg-sky text-night", "bg-coral text-night"]

function Agents() {
  return (
    <section id="agents" className={cn(PAGE, "py-20 md:py-32")}>
      <div className="flex flex-col justify-between gap-x-12 lg:flex-row lg:items-end">
        <h2 data-reveal="up" className="title max-w-[12ch] text-balance">Bring the agents you use</h2>
        <p data-reveal="up" style={nth(1)} className="lead mt-4 max-w-[46ch]">
          An agent keeps its own tools, login and habits. Pick one for each thread, and choose the provider it runs on separately.
        </p>
      </div>
      <ul className="mt-10 flex flex-col gap-2 md:mt-16 lg:h-88 lg:flex-row">
        {AGENTS.map((agent, index) => (
          <li key={agent.name} data-reveal="up" style={nth(index)} className="flex min-w-0 lg:flex-1 lg:transition-[flex-grow,opacity,translate]! lg:hover:flex-[1.6]">
            <div className={cn("flex w-full flex-col justify-between gap-8 rounded-[1.75rem] p-6 lg:p-7", FIELDS[index])}>
              <span className="name">{agent.name}</span>
              <span className="text-base leading-snug md:text-lg">{agent.note}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function AllFeatures() {
  return (
    <section className={cn(PAGE, "pb-20 md:pb-32")}>
      <h2 data-reveal="up" className="title">What is in it</h2>
      <div className="mt-10 gap-x-10 sm:columns-2 md:mt-16 lg:columns-3 xl:columns-4">
        {FEATURES.map((group) => (
          <div key={group.title} data-reveal="up" className="break-inside-avoid pb-12">
            <h3 className="pb-4 text-2xl font-bold tracking-tight [font-stretch:112%]">{group.title}</h3>
            <ul className="grid gap-2.5 text-base leading-snug">
              {group.items.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </div>
        ))}
      </div>
    </section>
  )
}

const CLONE = `git clone ${REPOSITORY_URL} daedalus-harness\ncd daedalus-harness`
const INSTALLS = [
  { id: "script", label: "Script", code: `${CLONE}\n./setup.sh`, note: "Needs git, Node 22 or newer, pnpm and a PostgreSQL server." },
  { id: "docker", label: "Docker", code: `${CLONE}\ndocker compose up -d --build\ndocker compose run --rm server token`, note: "Needs only Docker. The last line prints your access token." },
]

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle")
  const copy = async () => {
    // Over plain http on another host there is no clipboard, and the button says so.
    try {
      await navigator.clipboard.writeText(text)
      setState("copied")
    } catch {
      setState("failed")
    }
    setTimeout(() => setState("idle"), 2000)
  }
  return (
    <Button onClick={copy} aria-live="polite" className="h-11 bg-white px-5 text-base text-night hover:bg-sun">
      {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      {state === "copied" ? "Copied" : state === "failed" ? "Select and copy" : "Copy"}
    </Button>
  )
}

const STEPS = [
  { title: "Start the server", text: "On your own machine or any host you control, with the script or with Docker." },
  { title: "Log in an agent", text: "Open the app and enter your server’s address and token. Setup finds the agents on the machine and helps with the rest." },
  { title: "Give it something to do", text: "Point a project at a folder, choose an agent and say what you want. Close the lid if you like: the work is on the server." },
]

function Install() {
  return (
    <section id="install" className="bg-sun text-night">
      <div className={cn(PAGE, "grid gap-12 py-20 md:py-28 lg:grid-cols-2 lg:gap-16")}>
        <div>
          <h2 data-reveal="up" className="title text-balance">Up and running in three steps</h2>
          <ol className="mt-10 grid gap-8 md:mt-14">
            {STEPS.map((step, index) => (
              <li key={step.title} data-reveal="up" style={nth(index)}>
                <h3 className="name">{step.title}</h3>
                <p className="lead mt-2 max-w-[48ch]">{step.text}</p>
              </li>
            ))}
          </ol>
        </div>
        <div data-reveal="up" style={nth(2)} className="min-w-0 self-center rounded-[1.75rem] bg-night p-5 text-white md:p-9">
          <Tabs defaultValue="script" className="gap-5">
            <TabsList className="rounded-full bg-white/12 group-data-horizontal/tabs:h-11">
              {INSTALLS.map((install) => (
                <TabsTrigger key={install.id} value={install.id} className="rounded-full px-6 text-base text-white hover:text-white data-active:bg-white data-active:text-night dark:text-white dark:hover:text-white dark:data-active:bg-white dark:data-active:text-night">
                  {install.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {INSTALLS.map((install) => (
              <TabsContent key={install.id} value={install.id} className="grid gap-5">
                <pre className="min-h-32 font-mono text-sm leading-7 whitespace-pre-wrap [overflow-wrap:anywhere] md:text-base md:leading-8"><code>{install.code}</code></pre>
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <p className="max-w-[36ch] text-base leading-relaxed">{install.note}</p>
                  <CopyButton text={install.code} />
                </div>
              </TabsContent>
            ))}
          </Tabs>
        </div>
      </div>
    </section>
  )
}

function Footer() {
  return (
    <footer className="relative overflow-hidden bg-sea text-white">
      <span data-reveal="turn" className="pointer-events-none absolute top-[18%] right-[-6%] aspect-square w-[62%] text-[#0d3fd0] max-md:w-full"><Ring className="size-full" /></span>
      <div className={cn(PAGE, "relative flex min-h-[70svh] flex-col justify-between gap-16 py-12 md:py-16")}>
        <div className="flex flex-wrap items-start justify-between gap-8 text-lg">
          <p className="max-w-[38ch] leading-relaxed">Named after the builder of the labyrinth, who knew it helps to have a way back out.</p>
          <nav aria-label="Footer" className="flex flex-wrap gap-x-7 gap-y-2">
            {[...LINKS, { href: REPOSITORY_URL, label: "Source" }].map((link) => (
              <a key={link.href} href={link.href} className="rounded-sm py-1 underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-white">{link.label}</a>
            ))}
          </nav>
        </div>
        <p aria-hidden className="text-[16.5vw] leading-[0.8] font-extrabold tracking-[-0.055em] whitespace-nowrap select-none [font-stretch:118%]">Daedalus</p>
      </div>
    </footer>
  )
}

export default function App() {
  useReveal()
  return (
    <div id="top">
      <Header />
      <main>
        <div className="relative">
          <Hero />
          <Pocket />
          <Lead />
          <Keep />
          <Read />
        </div>
        <Film />
        <Desk />
        <Agents />
        <AllFeatures />
        <Install />
      </main>
      <Footer />
    </div>
  )
}
