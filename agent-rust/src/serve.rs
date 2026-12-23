//! Running the agent: over stdio for whoever spawned it, or on a thread of its
//! own for a client in this process.

use crate::app::Agent;
use crate::background;
use crate::env::AgentEnv;
use crate::rpc::{Dialect, Peer};
use crate::store::Store;
use serde_json::Value;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::mpsc;
use tokio::task::LocalSet;
use tokio_util::sync::CancellationToken;

fn runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()
}

async fn serve(
    env: AgentEnv, out: mpsc::UnboundedSender<Value>, incoming: mpsc::UnboundedReceiver<Value>, stop: CancellationToken,
) -> std::io::Result<()> {
    let store = Store::open(&env.home)?;
    let peer = Peer::new(out, Dialect::Acp);
    let agent = Agent::new(env, store, peer.clone());
    tokio::select! {
        () = peer.clone().serve(incoming, agent.clone()) => {}
        () = stop.cancelled() => peer.close(),
    }
    agent.shutdown();
    Ok(())
}

/// ACP over ndJSON on stdin and stdout, until stdin closes. Answers the exit
/// code.
pub fn stdio(env: AgentEnv) -> i32 {
    let runtime = match runtime() {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("daedalus: {err}");
            return 1;
        }
    };
    let code = LocalSet::new().block_on(&runtime, async {
        let (inward, incoming) = mpsc::unbounded_channel();
        let (out, outgoing) = mpsc::unbounded_channel();
        tokio::task::spawn_local(read(inward));
        let writer = tokio::task::spawn_local(write(outgoing));
        let code = tokio::select! {
            served = serve(env, out, incoming, CancellationToken::new()) => match served {
                Ok(()) => 0,
                Err(err) => {
                    eprintln!("daedalus: {err}");
                    1
                }
            },
            code = stopped() => code,
        };
        // The answers already given still have to be read.
        let _ = tokio::time::timeout(Duration::from_secs(1), writer).await;
        code
    });
    background::kill_all();
    // The thread blocked on stdin would keep the runtime's drop waiting.
    runtime.shutdown_background();
    code
}

/// A signal asking us to go. Handled, because jobs in groups of their own
/// would outlive a process that simply died.
async fn stopped() -> i32 {
    let (Ok(mut term), Ok(mut hup), Ok(mut int)) =
        (signal(SignalKind::terminate()), signal(SignalKind::hangup()), signal(SignalKind::interrupt()))
    else {
        return std::future::pending().await;
    };
    tokio::select! {
        _ = term.recv() => 143,
        _ = hup.recv() => 129,
        _ = int.recv() => 130,
    }
}

async fn read(inward: mpsc::UnboundedSender<Value>) {
    let mut lines = BufReader::with_capacity(256 * 1024, tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str(&line) {
            Ok(message) => drop(inward.send(message)),
            Err(err) => eprintln!("not JSON on stdin: {err}"),
        }
    }
}

async fn write(mut outgoing: mpsc::UnboundedReceiver<Value>) {
    let mut stdout = tokio::io::stdout();
    let mut buffer = Vec::new();
    while let Some(message) = outgoing.recv().await {
        buffer.clear();
        buffer.extend_from_slice(message.to_string().as_bytes());
        buffer.push(b'\n');
        // Whatever else is waiting goes in the same write.
        while buffer.len() < 256 * 1024
            && let Ok(message) = outgoing.try_recv()
        {
            buffer.extend_from_slice(message.to_string().as_bytes());
            buffer.push(b'\n');
        }
        if stdout.write_all(&buffer).await.is_err() || stdout.flush().await.is_err() {
            return;
        }
    }
}

/// An agent on a thread of its own.
pub struct Local {
    stop: CancellationToken,
    thread: std::thread::JoinHandle<std::io::Result<()>>,
}

/// Serve the same agent to a client in this process: same methods, same
/// messages, no pipe. A thread apart, so a long scan never freezes a screen.
/// Answers it with the two ends of the wire: to the agent, and from it.
pub fn local(
    env: AgentEnv, log: impl Fn(&str) + Send + 'static,
) -> std::io::Result<(Local, mpsc::UnboundedSender<Value>, mpsc::UnboundedReceiver<Value>)> {
    let (to_agent, incoming) = mpsc::unbounded_channel();
    let (out, from_agent) = mpsc::unbounded_channel();
    let stop = CancellationToken::new();
    let stopped = stop.clone();
    let thread = std::thread::Builder::new().name("agent".into()).spawn(move || {
        crate::util::set_log_sink(log);
        let runtime = runtime()?;
        LocalSet::new().block_on(&runtime, serve(env, out, incoming, stopped))
    })?;
    Ok((Local { stop, thread }, to_agent, from_agent))
}

impl Local {
    /// Hang up, and wait for the agent to put its things away.
    pub fn close(self) -> std::io::Result<()> {
        self.stop.cancel();
        let ended = self.thread.join();
        background::kill_all();
        ended.unwrap_or_else(|_| Err(std::io::Error::other("the agent crashed")))
    }
}

/// Run a client on this thread.
pub fn block_on<T>(work: impl Future<Output = T>) -> std::io::Result<T> {
    let runtime = runtime()?;
    let answer = LocalSet::new().block_on(&runtime, work);
    // A thread blocked on the terminal would keep the runtime's drop waiting.
    runtime.shutdown_background();
    Ok(answer)
}
