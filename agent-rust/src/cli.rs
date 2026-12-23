//! `daedalus`: the runtime as a command.
//!
//! With a prompt it answers once and exits; on a terminal without one it opens
//! the terminal UI (`tui/`); `daedalus acp` is the server a harness or an
//! editor spawns. The conversation lives in the runtime's own store, so
//! `--continue` and `--resume` pick it up from either.

use crate::client::{Client, Event, Question};
use crate::config::{self, Provider};
use crate::env::{self, AgentEnv, Effort};
use crate::session::Mode;
use crate::util::Json;
use crate::{VERSION, serve, tui};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{IsTerminal, Read, Write};
use std::path::PathBuf;
use std::time::Instant;
use tokio::sync::mpsc::UnboundedReceiver;

const INTERRUPTED: i32 = 130;
const USAGE: i32 = 2;

/// What this was run as: it is installed beside the other runtime's command,
/// and a hint has to name the one that gave it.
pub fn command() -> String {
    let name = std::env::args_os().next().and_then(|arg| Some(std::path::Path::new(&arg).file_name()?.to_string_lossy().into_owned()));
    name.unwrap_or_else(|| "daedalus".into())
}

fn help(config: &std::path::Path) -> String {
    let me = command();
    format!(
        r#"{me} {VERSION} - the Daedalus agent

Usage:
  {me} [options]                 open the terminal UI
  {me} [options] <prompt...>     answer one prompt and exit
  echo "prompt" | {me} [options]
  {me} acp                       serve ACP on stdin and stdout

Options:
  -m, --model <id>       model to run (default: the provider's default)
  -p, --provider <name>  provider from the config (default: 9router)
  -e, --effort <level>   none | minimal | low | medium | high | xhigh | max
  -c, --continue         continue the newest session in this directory
  -r, --resume <id>      continue a session by id
      --mode <mode>      default | acceptEdits | bypassPermissions | plan
  -y, --yes              run every tool without asking (bypassPermissions)
      --models           list the provider's models and exit
      --sessions         list this directory's sessions and exit
  -h, --help             show this help
  -v, --version          show the version

Config: {}
  {{"provider": "9router", "providers": {{"9router": {{"apiKey": "sk-..."}}}}}}
The key may also come from NINE_ROUTER_API_KEY or DAEDALUS_AGENT_API_KEY."#,
        config.display()
    )
}

#[derive(Default, Debug, PartialEq)]
struct Options {
    model: Option<String>,
    provider: Option<String>,
    effort: Option<String>,
    resume: Option<String>,
    mode: Option<String>,
    newest: bool,
    yes: bool,
    models: bool,
    sessions: bool,
    help: bool,
    version: bool,
    words: Vec<String>,
}

fn parse(args: impl IntoIterator<Item = String>) -> Result<Options, String> {
    let mut out = Options::default();
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            out.words.extend(args);
            break;
        }
        let Some(rest) = arg.strip_prefix('-').filter(|rest| !rest.is_empty()) else {
            out.words.push(arg);
            continue;
        };
        if let Some(long) = rest.strip_prefix('-') {
            let (name, value) = long.split_once('=').map_or((long, None), |(name, value)| (name, Some(value.to_string())));
            if let Some(slot) = text_option(&mut out, name) {
                *slot = Some(value.or_else(|| args.next()).ok_or(format!("--{name} needs a value"))?);
            } else if value.is_some() {
                return Err(format!("unknown option --{name}=..."));
            } else {
                *flag(&mut out, name).ok_or(format!("unknown option --{name}"))? = true;
            }
            continue;
        }
        // Short ones may be run together, the last taking the value: `-ym id`.
        for (at, letter) in rest.char_indices() {
            let name = match letter {
                'm' => "model",
                'p' => "provider",
                'e' => "effort",
                'r' => "resume",
                'c' => "continue",
                'y' => "yes",
                'h' => "help",
                'v' => "version",
                _ => return Err(format!("unknown option -{letter}")),
            };
            if let Some(slot) = text_option(&mut out, name) {
                let joined = &rest[at + letter.len_utf8()..];
                let value = if joined.is_empty() { args.next() } else { Some(joined.to_string()) };
                *slot = Some(value.ok_or(format!("-{letter} needs a value"))?);
                break;
            }
            if let Some(flag) = flag(&mut out, name) {
                *flag = true;
            }
        }
    }
    if out.newest && out.resume.is_some() {
        return Err("--continue and --resume are exclusive".into());
    }
    if let Some(mode) = out.mode.as_deref().filter(|mode| Mode::parse(mode).is_none()) {
        return Err(format!("--mode cannot be {mode}: default, acceptEdits, bypassPermissions or plan"));
    }
    if let Some(effort) = out.effort.as_deref().filter(|effort| Effort::parse(effort).is_none()) {
        return Err(format!("--effort cannot be {effort}: {}", Effort::ALL.map(Effort::id).join(", ")));
    }
    Ok(out)
}

fn text_option<'a>(out: &'a mut Options, name: &str) -> Option<&'a mut Option<String>> {
    Some(match name {
        "model" => &mut out.model,
        "provider" => &mut out.provider,
        "effort" => &mut out.effort,
        "resume" => &mut out.resume,
        "mode" => &mut out.mode,
        _ => return None,
    })
}

fn flag<'a>(out: &'a mut Options, name: &str) -> Option<&'a mut bool> {
    Some(match name {
        "continue" => &mut out.newest,
        "yes" => &mut out.yes,
        "models" => &mut out.models,
        "sessions" => &mut out.sessions,
        "help" => &mut out.help,
        "version" => &mut out.version,
        _ => return None,
    })
}

/// Which conversation to open.
#[derive(Clone)]
pub enum Start {
    New,
    Newest,
    Resume(String),
}

/// What both the command and the terminal UI are started with.
pub struct Launch {
    pub env: AgentEnv,
    pub provider: Provider,
    pub cwd: String,
    pub start: Start,
    pub mode: Option<String>,
}

fn dim(text: &str) -> String {
    if std::io::stderr().is_terminal() { format!("\x1b[2m{text}\x1b[22m") } else { text.into() }
}

fn red(text: &str) -> String {
    if std::io::stderr().is_terminal() { format!("\x1b[31m{text}\x1b[39m") } else { text.into() }
}

fn say(text: &str) {
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(text.as_bytes()).and_then(|()| out.flush());
}

fn fail(message: &str, code: i32) -> i32 {
    eprintln!("{} {message}", red(&format!("{}:", command())));
    code
}

pub fn main() -> i32 {
    let mut args = std::env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).peekable();
    if args.peek().is_some_and(|arg| arg == "acp") {
        return serve::stdio(AgentEnv::from_process());
    }
    let vars = env::process_vars();
    let path: PathBuf = config::home(&vars).join("config.json");
    let options = match parse(args) {
        Ok(options) => options,
        Err(why) => return fail(&format!("{why}\n\n{}", help(&path)), USAGE),
    };
    if options.help {
        say(&format!("{}\n", help(&path)));
        return 0;
    }
    if options.version {
        say(&format!("{VERSION}\n"));
        return 0;
    }
    let provider = match config::load(&path).and_then(|config| config::resolve(&config, options.provider.as_deref())) {
        Ok(provider) => provider,
        Err(why) => return fail(&why, 1),
    };
    if options.models {
        for (id, spec) in &provider.models {
            let mark = if *id == provider.default_model { '*' } else { ' ' };
            let size = |i: usize| (spec.get(i).and_then(Value::as_f64).unwrap_or(0.0) / 1000.0).round();
            let sizes = format!("{}k ctx, {}k out", size(0), size(1));
            // Dimmed for a reader, plain for a pipe.
            say(&format!("{mark} {id}  {}\n", if std::io::stdout().is_terminal() { dim(&sizes) } else { sizes }));
        }
        return 0;
    }
    let text = options.words.join(" ").trim().to_string();
    let piped = text.is_empty() && !options.sessions && !std::io::stdin().is_terminal();
    let text = if piped { read_stdin() } else { text };
    let screen = !options.sessions && text.is_empty() && !piped && std::io::stdout().is_terminal();
    if text.is_empty() && !screen && !options.sessions {
        return fail(&format!("no prompt\n\n{}", help(&path)), USAGE);
    }
    let env = AgentEnv { background_told: screen, ..AgentEnv::read(&layered(&options, &provider, vars, screen)) };
    if !options.sessions && env.api_key.is_none() {
        let or = provider.api_key_env.as_ref().map(|name| format!(" or set {name}")).unwrap_or_default();
        return fail(&format!("no API key for provider \"{}\". Put \"apiKey\" in {}{or}.", provider.name, path.display()), 1);
    }
    let cwd = match std::env::current_dir() {
        Ok(cwd) => cwd.display().to_string(),
        Err(err) => return fail(&format!("no working directory: {err}"), 1),
    };
    let launch = Launch {
        env,
        provider,
        cwd,
        start: match options.resume {
            Some(id) => Start::Resume(id),
            None if options.newest => Start::Newest,
            None => Start::New,
        },
        mode: if options.yes { Some("bypassPermissions".into()) } else { options.mode },
    };
    let ran = match () {
        () if screen => serve::block_on(tui::run(launch)),
        () if options.sessions => serve::block_on(sessions(launch)),
        () => serve::block_on(once(launch, text)),
    };
    match ran.map_err(|err| err.to_string()) {
        Ok(Ok(code)) => code,
        Ok(Err(why)) | Err(why) => fail(&why, 1),
    }
}

/// The provider first, then whatever `DAEDALUS_AGENT_*` the shell sets, then
/// the command line.
fn layered(options: &Options, provider: &Provider, vars: HashMap<String, String>, screen: bool) -> HashMap<String, String> {
    let set = |key: &str| vars.get(&format!("DAEDALUS_AGENT_{key}")).filter(|v| !v.is_empty()).cloned();
    let model = options.model.clone().or_else(|| set("MODEL")).unwrap_or_else(|| provider.default_model.clone());
    let mut out = config::provider_env(provider, &model, &vars);
    out.extend(vars);
    let mut set = |key: &str, value: &str| out.insert(format!("DAEDALUS_AGENT_{key}"), value.into());
    set("MODEL", &model);
    if let Some(effort) = &options.effort {
        set("EFFORT", effort);
    }
    if !screen {
        /* A held turn waits for somebody to change the model and resume, and a
           job in the background for a turn to hear of it. A command that exits
           with its answer has neither. */
        set("HOLD_ON_ERROR", "0");
        set("BACKGROUND_SHELL", "0");
    }
    out
}

fn read_stdin() -> String {
    let mut bytes = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).trim().to_string()
}

/// The id a launch names, or `None` for a new session.
pub async fn find<F>(request: impl Fn(&'static str, Value) -> F, start: &Start, cwd: &str) -> Result<Option<String>, String>
where
    F: Future<Output = Result<Value, String>>,
{
    match start {
        Start::New => Ok(None),
        Start::Resume(id) => Ok(Some(id.clone())),
        Start::Newest => {
            let listed = request("session/list", json!({ "cwd": cwd })).await?;
            let newest = listed.list("sessions").first().and_then(|s| s.text("sessionId")).map(String::from);
            newest.map(Some).ok_or(format!("no session to continue in {cwd}"))
        }
    }
}

async fn sessions(launch: Launch) -> Result<i32, String> {
    let (client, _events) = Client::open(launch.env, json!({}), |line| eprintln!("{line}")).await?;
    let listed = client.request("session/list", json!({ "cwd": launch.cwd })).await;
    client.close();
    for session in listed?.list("sessions") {
        let field = |key: &str| session.text(key).unwrap_or_default();
        say(&format!("{}  {}  {}\n", field("sessionId"), field("updatedAt"), field("title")));
    }
    Ok(0)
}

/// One prompt. The answer is what goes to stdout and everything else to stderr,
/// so `daedalus ... > answer.md` holds only the answer. The client claims
/// nothing optional: a question form and a subagent's own row have nowhere to
/// land here, so the runtime offers the one not at all and folds the other.
async fn once(launch: Launch, text: String) -> Result<i32, String> {
    let model = launch.env.model.clone();
    let (client, mut events) = Client::open(launch.env.clone(), json!({}), |line| eprintln!("{line}")).await?;
    let ran = answer(&client, &mut events, &launch, &text, &model).await;
    client.close();
    ran
}

async fn answer(
    client: &Client, events: &mut UnboundedReceiver<Event>, launch: &Launch, text: &str, model: &str,
) -> Result<i32, String> {
    let open = json!({ "cwd": launch.cwd, "mcpServers": [] });
    let session = match find(|method, params| client.request(method, params), &launch.start, &launch.cwd).await? {
        Some(id) => {
            client.request("session/resume", json!({ "sessionId": id, "cwd": launch.cwd, "mcpServers": [] })).await?;
            id
        }
        None => client.request("session/new", open).await?.text("sessionId").unwrap_or_default().to_string(),
    };
    if let Some(mode) = &launch.mode {
        client.request("session/set_mode", json!({ "sessionId": session, "modeId": mode })).await?;
    }
    let started = Instant::now();
    let mut screen = Screen::default();
    let mut interrupted = false;
    let turn = client.request("session/prompt", json!({ "sessionId": session, "prompt": [{ "type": "text", "text": text }] }));
    tokio::pin!(turn);
    let ended = loop {
        tokio::select! {
            biased;
            Some(event) = events.recv() => screen.draw(event),
            ended = &mut turn => break ended,
            _ = tokio::signal::ctrl_c() => {
                // The first asks the turn to stop; the second does not wait.
                if interrupted {
                    return Ok(INTERRUPTED);
                }
                interrupted = true;
                eprintln!("{}", dim("\ncancelling... (Ctrl-C again to quit)"));
                client.notify("session/cancel", json!({ "sessionId": session }));
            }
        }
    };
    while let Ok(event) = events.try_recv() {
        screen.draw(event);
    }
    screen.end_line();
    let ended = ended?;
    let stop = ended.text("stopReason").unwrap_or_default();
    let took = started.elapsed().as_secs_f64();
    eprintln!("{}", dim(&format!("\n[{stop} in {took:.1}s - {model} - resume: {} -r {session}]", command())));
    Ok(match stop {
        "end_turn" => 0,
        "cancelled" => INTERRUPTED,
        _ => 1,
    })
}

/// The turn as lines on a terminal.
#[derive(Default)]
struct Screen {
    mid_line: bool,
    thinking: bool,
    titles: HashMap<String, String>,
    said: HashSet<String>,
}

impl Screen {
    /// End a run of streamed text, so what follows starts on a line of its own.
    fn end_line(&mut self) {
        if std::mem::take(&mut self.mid_line) {
            say("\n");
        }
        if std::mem::take(&mut self.thinking) {
            eprintln!();
        }
    }

    fn title(&self, id: &str) -> &str {
        self.titles.get(id).map_or("tool", String::as_str)
    }

    fn draw(&mut self, event: Event) {
        match event {
            Event::Update { update, .. } => self.update(&update),
            Event::Note { method, params } if method == crate::turn::RETRY => {
                let Some(attempt) = params["attempt"].as_u64() else { return };
                self.end_line();
                let of = params["of"].as_u64().map(|of| format!(" of {of}")).unwrap_or_default();
                let why = params.text("message").unwrap_or("request failed");
                eprintln!("{}", dim(&format!("retrying ({attempt}{of}): {why}")));
            }
            Event::Note { .. } => {}
            Event::Ask(question) => {
                self.end_line();
                tokio::task::spawn_blocking(move || ask(question));
            }
            // Never claimed, so never sent.
            Event::Form(question) => question.answer(json!({ "action": "decline" })),
        }
    }

    fn update(&mut self, update: &Value) {
        let text = || update["content"].text("text").unwrap_or_default();
        let id = || update.text("toolCallId").unwrap_or_default().to_string();
        match update.text("sessionUpdate").unwrap_or_default() {
            "agent_message_chunk" if !text().is_empty() => {
                if std::mem::take(&mut self.thinking) {
                    eprintln!();
                }
                say(text());
                self.mid_line = !text().ends_with('\n');
            }
            "agent_thought_chunk" if !text().is_empty() && std::io::stderr().is_terminal() => {
                if !self.thinking {
                    self.end_line();
                }
                self.thinking = true;
                eprint!("{}", dim(text()));
            }
            "tool_call" | "tool_call_update" => {
                let status = update.text("status");
                if let Some(title) = update.text("title") {
                    self.titles.insert(id(), title.into());
                }
                /* Announced before its arguments are in, as "Run command", and
                   named with them once it starts: that is the line worth having. */
                if status != Some("pending") && !self.said.contains(&id()) {
                    self.said.insert(id());
                    self.end_line();
                    eprintln!("{}", dim(&format!("- {}", self.title(&id()))));
                }
                if status == Some("failed") {
                    self.end_line();
                    eprintln!("{}", red(&format!("  {} failed", self.title(&id()))));
                }
            }
            _ => {}
        }
    }
}

/// A permission needs a person. The prompt may have come down a pipe, so the
/// answer is read from the terminal and never from stdin.
fn ask(question: Question) {
    let call = &question.params["toolCall"];
    let title = call.text("title").unwrap_or("a tool");
    let command = call["rawInput"].text("command").filter(|command| *command != title);
    let detail = command.map(|command| format!("\n  {command}")).unwrap_or_default();
    eprint!("Allow {title}?{detail}\n  [y]es / [a]lways / [N]o: ");
    let answer = read_tty();
    if answer.is_none() {
        eprintln!("{}", red("no terminal to ask on; rejected. Use --yes to run tools unattended."));
    }
    let option = match answer.as_deref() {
        Some("y" | "yes") => "allow",
        Some("a" | "always") => "allow_always",
        _ => "reject",
    };
    question.answer(json!({ "outcome": { "outcome": "selected", "optionId": option } }));
}

fn read_tty() -> Option<String> {
    let mut line = String::new();
    let tty = std::fs::File::open("/dev/tty").ok()?;
    std::io::BufRead::read_line(&mut std::io::BufReader::new(tty), &mut line).ok()?;
    Some(line.trim().to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(line: &str) -> Result<Options, String> {
        parse(line.split(' ').map(String::from))
    }

    #[test]
    fn options_come_in_every_usual_spelling() {
        let got = read("-ym gpt fix --effort=low the -c bug").unwrap();
        assert_eq!((got.model.as_deref(), got.effort.as_deref()), (Some("gpt"), Some("low")));
        assert!(got.yes && got.newest);
        assert_eq!(got.words, ["fix", "the", "bug"]);
        assert_eq!(read("-mgpt -- -y").unwrap(), Options { model: Some("gpt".into()), words: vec!["-y".into()], ..Options::default() });
    }

    #[test]
    fn what_cannot_be_meant_is_refused() {
        for line in ["--nope", "-z", "-m", "--yes=1", "-c -r x", "--mode loud", "-e loud"] {
            assert!(read(line).is_err(), "{line}");
        }
    }

    #[test]
    fn the_shell_outranks_the_provider_and_the_flags_the_shell() {
        let config = config::load(std::path::Path::new("/nonexistent/config.json")).unwrap();
        let provider = config::resolve(&config, None).unwrap();
        let vars = HashMap::from([("DAEDALUS_AGENT_MODEL", "mine"), ("DAEDALUS_AGENT_BASE_URL", "http://x")]);
        let vars: HashMap<String, String> = vars.into_iter().map(|(k, v)| (k.into(), v.into())).collect();
        let env = AgentEnv::read(&layered(&Options::default(), &provider, vars.clone(), true));
        assert_eq!((env.model.as_str(), env.base_url.as_deref(), env.hold_on_error), ("mine", Some("http://x"), true));
        let flags = Options { model: Some("flag".into()), ..Options::default() };
        let env = AgentEnv::read(&layered(&flags, &provider, vars, false));
        assert_eq!((env.model.as_str(), env.hold_on_error, env.background_shell), ("flag", false, false));
    }
}
