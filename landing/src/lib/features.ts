/* What the page claims, in words. Each line is something the harness does today. */

export const AGENTS = [
  { name: "Claude Code", note: "On your Claude login, or an API key" },
  { name: "Codex", note: "On your ChatGPT login, or an API key" },
  { name: "OpenCode", note: "With the providers you set up in it" },
  { name: "Daedalus Agent", note: "Our own runtime, for any OpenAI-compatible model" },
  { name: "Any ACP agent", note: "Added from the registry, or by its command" },
]

export const FEATURES = [
  {
    title: "Threads",
    items: [
      "Queue messages, or steer a running turn",
      "Pause at the next step and resume",
      "Hold a failed turn, then carry on with another model",
      "Rewind to an earlier turn",
      "Fork a thread, or open an aside on a passage",
      "Set a goal the agent keeps working toward",
      "Mention files, commits, branches and other threads with @",
      "Pin, tag, close and search threads",
      "Import the threads your agents already have",
      "Answers drawn as charts, tables and forms",
    ],
  },
  {
    title: "Agents and models",
    items: [
      "Change model or effort in the middle of a thread",
      "Profiles for each provider, with keys kept on the server",
      "Personas, and rules per project",
      "Plan quota and spend, down to each model call",
      "Peak and off-peak prices shown before you send",
    ],
  },
  {
    title: "Code",
    items: [
      "Diffs by turn, by thread or by branch",
      "Stage or discard a single hunk",
      "Revert exactly what one turn changed",
      "A git worktree for each thread",
      "Drafted commit messages and a commit graph",
      "A file tree and a code editor",
    ],
  },
  {
    title: "Workspace",
    items: [
      "Threads, files and pages in tabs and split panels",
      "Terminals, and shell commands with !",
      "A browser that you and the agent share",
      "Command palette and editable shortcuts",
      "A theme studio, and light and dark modes",
    ],
  },
  {
    title: "Tools for agents",
    items: [
      "MCP servers, with OAuth sign-in",
      "Browse an MCP registry and install from it",
      "Skills and slash commands",
      "Import what Claude Code and Codex already use",
      "Web search on the provider you choose",
      "A knowledge base for each project",
    ],
  },
  {
    title: "Agents together",
    items: [
      "Subagents you can open, follow and stop",
      "One agent can ask another",
      "Workflows where every step is a real thread",
      "Workflow runs that resume after a restart",
    ],
  },
  {
    title: "Signals",
    items: [
      "Start from a schedule, a webhook, a poll or an event",
      "Wait days for a person, a timer or a push",
      "Templates for reviews, triage and inbox replies",
      "Simulate a flow before you turn it on",
      "Dry run with every write denied",
    ],
  },
  {
    title: "Tasks",
    items: [
      "Boards with lists, sprints and saved views",
      "Custom fields and your own columns",
      "Start a thread from a task",
      "The agent’s plan ticks off on the card",
    ],
  },
  {
    title: "On every device",
    items: [
      "Desktop, browser and phone on the same threads",
      "Push notifications when a turn ends or needs you",
      "One inbox for every waiting request",
      "Voice notes, and a voice assistant",
      "Several servers in one app",
      "Connect to a server over SSH",
    ],
  },
  {
    title: "Your server",
    items: [
      "Runs on Node and PostgreSQL, or Docker",
      "Behind your own access token",
      "Backup, restore and import between servers",
      "Running turns can survive a server restart",
      "Retention settings for old threads",
    ],
  },
]
