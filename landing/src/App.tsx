import { useState, type ReactNode } from "react"
import { Check, Copy, Moon, Sun } from "lucide-react"

import { Logo } from "@/components/logo"
import { Maze } from "@/components/maze"
import { PhoneShot, WindowShot } from "@/components/shot"
import { Tile } from "@/components/tile"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AGENTS, FEATURES } from "@/lib/features"
import { useReveal } from "@/lib/motion"
import { DOWNLOADS, REPOSITORY_URL, type Download } from "@/lib/site"
import { useTheme } from "@/lib/theme"
import { cn } from "@/lib/utils"

const LINKS = [
  { href: "#features", label: "Features" },
  { href: "#agents", label: "Agents" },
  { href: "#install", label: "Install" },
]

function Header() {
  const { dark, toggle } = useTheme()
  return (
    <header className="sticky top-0 z-10 bg-background">
      <div className="flex h-16 items-center justify-between gap-4 px-5 md:px-4">
        <a href="#top" className="flex items-center gap-2.5 text-lg font-semibold tracking-tight">
          <Logo className="size-7" /> Daedalus
        </a>
        <nav aria-label="Main" className="flex items-center gap-1">
          {LINKS.map((link) => (
            <Button key={link.href} variant="ghost" nativeButton={false} render={<a href={link.href} />} className="hidden sm:inline-flex">
              {link.label}
            </Button>
          ))}
          <Button variant="ghost" size="icon" onClick={toggle} aria-label={dark ? "Use the light theme" : "Use the dark theme"}>
            {dark ? <Sun aria-hidden /> : <Moon aria-hidden />}
          </Button>
          <Button nativeButton={false} render={<a href="#download" />}>
            Download
          </Button>
        </nav>
      </div>
    </header>
  )
}

function Hero() {
  return (
    <section className="grid gap-2">
      <Tile tone="inverse" className="px-5 pt-10 pb-6 md:px-8 md:pt-14 md:pb-8">
        <h1 className="text-[clamp(2.5rem,7.1vw,9rem)] leading-[0.95] font-semibold tracking-[-0.045em]">
          Give every agent <br className="md:hidden" />a thread
        </h1>
        <div className="mt-8 grid gap-6 md:mt-10 md:grid-cols-[1fr_auto] md:items-end">
          <p className="max-w-[46ch] text-lg leading-snug md:text-xl">
            Daedalus runs Claude Code, Codex, OpenCode and any ACP agent on your own machine. Follow them from your desktop, browser or phone.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="lg" nativeButton={false} render={<a href="#download" />} className="bg-primary-foreground text-primary hover:bg-primary-foreground/85">
              Download
            </Button>
            <Button size="lg" variant="link" nativeButton={false} render={<a href="#install" />} className="text-primary-foreground">
              Install the server
            </Button>
          </div>
        </div>
      </Tile>
      <Tile delay={80} className="relative p-3 md:p-6 lg:pr-[17%] lg:pb-14">
        <WindowShot eager name="win-thread" alt="Daedalus on Windows: a Claude Code thread has fixed a login bug and asks to run the tests" className="max-sm:hidden" />
        <PhoneShot name="phone-thread" alt="The same thread on an Android phone, with the same Allow and Deny buttons" className="mx-auto my-3 max-w-[300px] sm:hidden lg:absolute lg:right-[4%] lg:bottom-6 lg:my-0 lg:block lg:w-[21%] lg:max-w-none" />
      </Tile>
    </section>
  )
}

/** A feature: words above, the app itself below. */
function Feature({ title, text, children, className, delay }: { title: string; text: string; children: ReactNode; className?: string; delay?: number }) {
  return (
    <Tile delay={delay} className={cn("flex flex-col justify-between gap-8 p-5 md:p-6", className)}>
      <div className="grid gap-2.5">
        <h3 className="tile-title">{title}</h3>
        <p className="max-w-[56ch] text-base leading-relaxed">{text}</p>
      </div>
      {children}
    </Tile>
  )
}

/** A phone that runs off the bottom of its tile. */
const PHONE = "mx-auto -mb-28 w-full max-w-[300px]"

function Features() {
  return (
    <section id="features" className="pt-24 md:pt-36">
      <h2 data-reveal className="display px-3 pb-10 md:px-2 md:pb-14">Leave it working. Stay in charge.</h2>
      <div className="grid gap-2 lg:grid-cols-12">
        <Feature className="lg:col-span-8" title="See what each turn changed" text="Changes are measured by git, so edits made by shell commands show up too. Stage or discard a hunk, commit from the same panel, or put one turn back.">
          <WindowShot name="win-changes" alt="The Source Control panel beside a thread, with changed files, branches and a diff" zoom={1.3} x={0.231} className="aspect-[4/3] md:aspect-[16/10]" />
        </Feature>
        <Feature className="lg:col-span-4" delay={80} title="Answer from wherever you are" text="When an agent needs a yes, your phone gets a push. Requests from every project sit in one inbox.">
          <PhoneShot name="phone-inbox" alt="The inbox on an Android phone, with two requests waiting to be allowed or denied" className={PHONE} />
        </Feature>

        <Feature className="lg:col-span-4" title="Answers you can read at a glance" text="An agent can draw its answer as charts, tables and forms, right in the thread.">
          <PhoneShot name="phone-answer" alt="An answer on an Android phone, drawn as figures and a bar chart of build times" className={PHONE} />
        </Feature>
        <Feature className="lg:col-span-8" delay={80} title="One agent can lead others" text="Hand work to a subagent, ask another agent, or run a workflow. Every step is a real thread that you can open, follow and stop.">
          <WindowShot name="win-workflow" alt="A running workflow: one step lists the routes, three audit them in parallel, one judges" zoom={1.55} x={0.25} className="aspect-[4/3] md:aspect-[3/2]" />
        </Feature>

        <Feature className="lg:col-span-7" title="Some work can start itself" text="Signals run when a pull request opens, a webhook fires or a schedule comes round. A run can wait days for a person or a push, and it survives restarts while it waits.">
          <WindowShot name="win-signal" alt="The signal builder with a pull request review: webhook, review, wait for a push, review again" zoom={1.9} x={0.06} y={0.28} className="aspect-[4/3] md:aspect-[16/10]" />
        </Feature>
        <Feature className="lg:col-span-5" delay={80} title="Plan work on a board" text="Start a thread from a task. The agent keeps its plan on the card, so you can see what is done without reading the thread.">
          <WindowShot name="win-board" alt="A task board with cards to do and in progress" zoom={1.6} x={0.36} className="aspect-[4/3] lg:aspect-[10/9]" />
        </Feature>
      </div>
    </section>
  )
}

function Agents() {
  return (
    <section id="agents" className="grid gap-10 pt-24 md:pt-36 lg:grid-cols-12 lg:gap-2">
      <div data-reveal className="grid content-start gap-5 px-3 md:px-2 lg:col-span-5 lg:pr-10">
        <h2 className="display">Bring the agents you already use</h2>
        <p className="max-w-[46ch] text-lg leading-relaxed">
          Daedalus speaks the Agent Client Protocol, so an agent keeps its own tools, login and habits. Pick one for each thread, and choose the provider it runs on separately.
        </p>
      </div>
      <ul className="grid gap-1 lg:col-span-7">
        {AGENTS.map((agent, index) => (
          <li
            key={agent.name}
            data-reveal
            style={{ transitionDelay: `${index * 60}ms` }}
            className={cn("grid gap-1 rounded-xl px-5 py-5 md:grid-cols-2 md:items-center md:px-6 md:py-6", index % 2 === 0 ? "bg-tile-strong" : "bg-tile")}
          >
            <span className="text-2xl font-semibold tracking-tight">{agent.name}</span>
            <span className="text-base">{agent.note}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function AllFeatures() {
  return (
    <section className="pt-24 md:pt-36">
      <Tile className="px-5 py-10 md:px-8 md:py-14">
        <h2 className="display pb-10 md:pb-14">Everything it does</h2>
        <div className="gap-x-8 sm:columns-2 lg:columns-3 xl:columns-4">
          {FEATURES.map((group) => (
            <div key={group.title} data-reveal className="break-inside-avoid pb-10">
              <h3 className="pb-3 text-xl font-semibold tracking-tight">{group.title}</h3>
              <ul className="grid gap-2 text-base leading-snug">
                {group.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Tile>
    </section>
  )
}

const CLONE = `git clone ${REPOSITORY_URL ?? "<repository>"} daedalus-harness\ncd daedalus-harness`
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
    <Button variant="secondary" size="sm" onClick={copy} aria-live="polite">
      {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      {state === "copied" ? "Copied" : state === "failed" ? "Select and copy" : "Copy"}
    </Button>
  )
}

function Install() {
  return (
    <section id="install" className="pt-24 md:pt-36">
      <h2 data-reveal className="display px-3 pb-10 md:px-2 md:pb-14">Up and running on your machine</h2>
      <ol className="grid gap-2 lg:grid-cols-12">
        <li className="contents">
          <Tile tone="inverse" className="grid content-between gap-8 p-5 md:p-6 lg:col-span-6">
            <h3 className="tile-title">First, start the server</h3>
            <Tabs defaultValue="script" className="gap-3">
              <TabsList className="bg-primary-foreground/12 group-data-horizontal/tabs:h-10">
                {INSTALLS.map((install) => (
                  <TabsTrigger key={install.id} value={install.id} className="px-4 text-sm text-primary-foreground hover:text-primary-foreground data-active:bg-primary-foreground data-active:text-primary dark:text-primary-foreground dark:hover:text-primary-foreground dark:data-active:bg-primary-foreground dark:data-active:text-primary">
                    {install.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              {INSTALLS.map((install) => (
                <TabsContent key={install.id} value={install.id} className="grid gap-3">
                  <div data-ui className="grid gap-3 rounded-lg bg-card p-4 text-card-foreground">
                    <pre className="min-h-24 font-mono text-sm leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{install.code}</code></pre>
                    <div className="justify-self-end"><CopyButton text={install.code} /></div>
                  </div>
                  <p className="text-base leading-relaxed">{install.note}</p>
                </TabsContent>
              ))}
            </Tabs>
          </Tile>
        </li>
        <li className="contents">
          <Tile tone="strong" delay={80} className="grid content-between gap-8 p-5 md:p-6 lg:col-span-3">
            <h3 className="tile-title">Then log in an agent</h3>
            <p className="text-base leading-relaxed">Open the app and enter your server’s address and token. Setup finds the agents on the machine and helps with the rest.</p>
          </Tile>
        </li>
        <li className="contents">
          <Tile delay={160} className="grid content-between gap-8 p-5 md:p-6 lg:col-span-3">
            <h3 className="tile-title">Now give it a thread</h3>
            <p className="text-base leading-relaxed">Point a project at a folder, choose an agent and say what you want done. Close the lid if you like. The work is on the server.</p>
          </Tile>
        </li>
      </ol>
    </section>
  )
}

function DownloadButton({ item }: { item: Download }) {
  const className = "min-w-32 max-sm:w-full bg-primary-foreground text-primary hover:bg-primary-foreground/85"
  if (!item.href) {
    return (
      <Button size="lg" disabled className={cn(className, item.soon && "bg-primary-foreground/15 text-primary-foreground", "disabled:opacity-100")}>
        {item.soon ? "Coming soon" : item.action}<span className="sr-only"> for {item.name}</span>
      </Button>
    )
  }
  return (
    <Button size="lg" nativeButton={false} render={<a href={item.href} />} className={className}>
      {item.action}<span className="sr-only"> for {item.name}</span>
    </Button>
  )
}

function Downloads() {
  return (
    <section id="download" className="grid gap-2 pt-24 md:pt-36 lg:grid-cols-12">
      <Tile tone="inverse" className="px-5 py-8 md:px-8 md:py-10 lg:col-span-7">
        <h2 className="display">Get the app</h2>
        <p className="max-w-[48ch] pt-4 pb-8 text-lg leading-relaxed">One app for every device. Each one connects to the server you run. iPhone and iPad are next.</p>
        <ul className="grid gap-1">
          {DOWNLOADS.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-xl bg-primary-foreground/8 px-4 py-4 transition-colors hover:bg-primary-foreground/12 md:px-5">
              <div className="grid gap-0.5">
                <span className="text-xl font-semibold tracking-tight">{item.name}</span>
                <span className="text-base">{item.detail}</span>
              </div>
              <DownloadButton item={item} />
            </li>
          ))}
        </ul>
      </Tile>
      <Tile tone="strong" delay={80} className="grid place-items-center p-8 md:p-12 lg:col-span-5">
        <Maze className="w-full max-w-[560px]" />
      </Tile>
    </section>
  )
}

function Footer() {
  return (
    <footer className="pt-2">
      <Tile className="px-5 pt-6 md:px-8 md:pt-8">
        <div className="flex flex-wrap items-start justify-between gap-6 text-base">
          <p className="max-w-[44ch] leading-relaxed">In the myth, Daedalus built the labyrinth, and a thread was the way back out.</p>
          <nav aria-label="Footer" className="flex flex-wrap gap-x-6 gap-y-2">
            {[...LINKS, { href: "#download", label: "Download" }].map((link) => (
              <a key={link.href} href={link.href} className="rounded-sm py-1 underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50">{link.label}</a>
            ))}
            {REPOSITORY_URL && <a href={REPOSITORY_URL} className="rounded-sm py-1 underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50">Source</a>}
          </nav>
        </div>
        <p aria-hidden className="mt-12 -mb-[0.16em] text-center text-[23.5vw] leading-[0.8] font-semibold tracking-[-0.055em] whitespace-nowrap select-none md:mt-20">
          Daedalus
        </p>
      </Tile>
    </footer>
  )
}

export default function App() {
  useReveal()
  return (
    <div id="top" className="mx-auto max-w-[1760px]">
      <Header />
      <main className="px-2">
        <Hero />
        <Features />
        <Agents />
        <AllFeatures />
        <Install />
        <Downloads />
      </main>
      <div className="px-2 pb-2">
        <Footer />
      </div>
    </div>
  )
}
