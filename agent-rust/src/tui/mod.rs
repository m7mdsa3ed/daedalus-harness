//! The terminal UI: an ACP client of an agent in the same process.
//!
//! `screen.rs` holds the state and answers keys, `transcript.rs` the
//! conversation, `view.rs` draws a frame. This file owns the terminal and the
//! loop: whatever has arrived is taken in, then drawn once.

mod diff;
mod editor;
mod markdown;
mod menu;
mod screen;
mod text;
mod theme;
mod transcript;
mod view;

use crate::cli::Launch;
use crate::client::{Client, Event as Said};
use crossterm::clipboard::CopyToClipboard;
use crossterm::event::{
    DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture, Event, EventStream,
    KeyboardEnhancementFlags, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
};
use crossterm::execute;
use crossterm::terminal::{SetTitle, supports_keyboard_enhancement};
use futures::StreamExt;
use ratatui::DefaultTerminal;
use screen::{Msg, Screen};
use serde_json::json;
use std::io::stdout;
use std::time::{Duration, Instant};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::mpsc;

/// No more often than this, however fast words arrive.
const FRAME: Duration = Duration::from_millis(33);
/// A spinner's step.
const TICK: Duration = Duration::from_millis(100);

/// The terminal, for as long as this is held. Put back however that ends;
/// `ratatui::try_init` sees to a panic.
struct Terminal {
    screen: DefaultTerminal,
    keys: bool,
}

impl Terminal {
    fn open() -> std::io::Result<Self> {
        let screen = ratatui::try_init()?;
        // Tells shift+enter from enter, where the terminal can.
        let keys = supports_keyboard_enhancement().unwrap_or(false);
        execute!(stdout(), EnableMouseCapture, EnableBracketedPaste)?;
        if keys {
            execute!(stdout(), PushKeyboardEnhancementFlags(KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES))?;
        }
        Ok(Self { screen, keys })
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if self.keys {
            let _ = execute!(stdout(), PopKeyboardEnhancementFlags);
        }
        let _ = execute!(stdout(), DisableMouseCapture, DisableBracketedPaste);
        ratatui::restore();
    }
}

pub async fn run(launch: Launch) -> Result<i32, String> {
    // What the agent may ask of this client, which is all a harness offers.
    let offers = json!({
        "fs": { "readTextFile": false, "writeTextFile": false },
        "session": { "compaction": {}, "configOptions": { "boolean": {} } },
        "plan": {},
        "elicitation": { "form": {}, "url": {} },
        "subagents": {},
    });
    let (tx, mut messages) = mpsc::unbounded_channel();
    let log = tx.clone();
    let log = move |line: &str| drop(log.send(Msg::Log(line.into())));
    let (client, mut events) = Client::open(launch.env.clone(), offers, log).await?;
    let mut screen = Screen::new(client, tx, launch);
    let ran = turn(&mut screen, &mut events, &mut messages).await;
    if let Some(id) = screen.close() {
        println!("resume: {} -r {id}", crate::cli::command());
    }
    ran.map(|()| 0).map_err(|err| err.to_string())
}

async fn turn(
    screen: &mut Screen, events: &mut mpsc::UnboundedReceiver<Said>, messages: &mut mpsc::UnboundedReceiver<Msg>,
) -> std::io::Result<()> {
    let mut terminal = Terminal::open()?;
    let mut keys = EventStream::new();
    let (mut term, mut hup) = (signal(SignalKind::terminate())?, signal(SignalKind::hangup())?);
    let mut seen = view::Seen::default();
    let started = Instant::now();
    let mut drawn = started.checked_sub(FRAME).unwrap_or(started);
    let mut stale = true;
    let mut title = None;
    while !screen.quit {
        if stale && drawn.elapsed() >= FRAME {
            let tick = (started.elapsed().as_millis() / TICK.as_millis()) as usize;
            terminal.screen.draw(|frame| view::draw(frame, screen, &mut seen, tick))?;
            (drawn, stale) = (Instant::now(), false);
            if title != screen.title {
                title.clone_from(&screen.title);
                execute!(stdout(), SetTitle(title.as_deref().map_or("daedalus".into(), |t| format!("{t} - daedalus"))))?;
            }
        }
        let wait = if stale { FRAME.saturating_sub(drawn.elapsed()) } else if screen.moving() { TICK } else { Duration::from_secs(3600) };
        tokio::select! {
            // What the agent said is read before what it answered: a turn's
            // last words are sent ahead of its end.
            biased;
            _ = term.recv() => break,
            _ = hup.recv() => break,
            Some(event) = events.recv() => {
                screen.event(event);
                while let Ok(event) = events.try_recv() {
                    screen.event(event);
                }
            }
            key = keys.next() => match key {
                Some(Ok(event)) => on_terminal(screen, event, seen.page),
                Some(Err(err)) => return Err(err),
                None => break,
            },
            Some(message) = messages.recv() => screen.message(message),
            () = tokio::time::sleep(wait) => {}
        }
        screen.sweep();
        stale = true;
        if let Some(text) = screen.copy.take() {
            execute!(stdout(), CopyToClipboard::to_clipboard_from(text))?;
        }
        if std::mem::take(&mut screen.suspend) {
            drop(keys);
            drop(terminal);
            // SAFETY: a signal to ourselves, which the shell answers with `fg`.
            unsafe { libc::raise(libc::SIGTSTP) };
            terminal = Terminal::open()?;
            keys = EventStream::new();
        }
    }
    Ok(())
}

fn on_terminal(screen: &mut Screen, event: Event, page: usize) {
    match event {
        Event::Key(key) => screen.key(key, page),
        Event::Paste(text) => screen.paste(&text),
        Event::Mouse(mouse) => screen.mouse(mouse),
        _ => {}
    }
}
