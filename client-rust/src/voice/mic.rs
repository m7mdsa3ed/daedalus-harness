//! The microphone and the speakers on Windows, through the sound calls that every Windows has. They turn whatever
//! the devices give and take into the sound that is asked for here.
//!
//! Nothing here takes the voice out of what the microphone hears, so in a conversation it hears nothing while the
//! voice speaks: it would answer itself. A press stops the voice instead.

use super::{Clip, Heard, RATE, loudness, wav};
use futures::channel::{mpsc::UnboundedSender, oneshot};
use std::{
    cell::RefCell,
    collections::VecDeque,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering::Relaxed},
    },
    thread,
    time::{Duration, Instant},
};
use windows::{
    Win32::{
        Media::{
            Audio::{CALLBACK_NULL, HWAVEIN, WAVE_FORMAT_PCM, WAVE_MAPPER, WAVEFORMATEX, WAVEHDR, WHDR_DONE, waveInAddBuffer, waveInClose, waveInGetNumDevs, waveInOpen, waveInPrepareHeader, waveInReset, waveInStart, waveInUnprepareHeader, HWAVEOUT, waveOutClose, waveOutOpen, waveOutPrepareHeader, waveOutReset, waveOutUnprepareHeader, waveOutWrite},
            MMSYSERR_ALLOCATED, MMSYSERR_BADDEVICEID, MMSYSERR_NODRIVER,
        },
        UI::{Input::KeyboardAndMouse::GetAsyncKeyState, WindowsAndMessaging::GetForegroundWindow},
    },
    core::PSTR,
};

/// The server takes 25 MB, which is over 13 minutes of this.
const MOST: usize = 25 * 1024 * 1024 - 256 * 1024;
/// Windows fills one of these after another, and plays one after another.
const PIECES: usize = 8;
/// How long each is, in milliseconds.
const LONG: u32 = 30;
const LOOK: Duration = Duration::from_millis(10);

/// What the thread that records and the window tell each other.
#[derive(Default)]
struct Take {
    end: AtomicBool,
    over: AtomicBool,
    level: AtomicU32,
}

struct Note {
    take: Arc<Take>,
    said: oneshot::Receiver<Vec<u8>>,
}

thread_local! {
    static NOTE: RefCell<Option<Note>> = const { RefCell::new(None) };
}

pub fn can() -> bool {
    true
}

/// Start to record. There is nothing here that hears words by itself, so without a model it says so.
pub async fn listen(record: bool) -> Result<(), String> {
    hush();
    if !record {
        return Err("This app needs a voice model to listen. Pick one in Settings, AI helpers, Voice notes.".into());
    }
    let take = Arc::new(Take::default());
    let (opened, open) = oneshot::channel();
    let (tell, said) = oneshot::channel();
    let own = take.clone();
    let work = move || {
        let _ = tell.send(self::record(&own, opened));
        own.over.store(true, Relaxed);
    };
    thread::Builder::new().name("microphone".into()).spawn(work).map_err(|e| e.to_string())?;
    NOTE.set(Some(Note { take, said }));
    open.await.unwrap_or_else(|_| Err("The microphone would not start.".into()))
}

/// End it, and what was said.
pub async fn heard() -> Result<Heard, String> {
    let Some(note) = NOTE.take() else { return Ok(Heard::Words(String::new())) };
    note.take.end.store(true, Relaxed);
    let said = note.said.await.unwrap_or_default();
    Ok(if said.is_empty() { Heard::Words(String::new()) } else { Heard::Audio(Rc::new(Clip { bytes: wav(&said), mime: "audio/wav".into() })) })
}

/// End it, and forget what was said.
pub fn hush() {
    if let Some(note) = NOTE.take() {
        note.take.end.store(true, Relaxed);
    }
}

/// How loud it is now, from 0 to 1.
pub fn level() -> Option<f32> {
    NOTE.with_borrow(|note| note.as_ref().map(|n| f32::from_bits(n.take.level.load(Relaxed))))
}

/// It ended by itself: the recording is as long as it may be, or the microphone went.
pub fn over() -> bool {
    NOTE.with_borrow(|note| note.as_ref().is_some_and(|n| n.take.over.load(Relaxed)))
}

/// Once a key that is down now comes up, or another window comes to the front: how long it was down.
pub fn let_go() -> impl Future<Output = i64> {
    let from = Instant::now();
    let down = |key: &i32| unsafe { GetAsyncKeyState(*key) < 0 };
    let front = || unsafe { GetForegroundWindow() }.0 as usize;
    // The numbers before 8 are the buttons of a mouse.
    let held: Vec<i32> = (8..255).filter(down).collect();
    let ours = front();
    let (tell, up) = oneshot::channel();
    thread::spawn(move || {
        while !held.is_empty() && held.iter().all(down) && front() == ours {
            thread::sleep(LOOK);
        }
        let _ = tell.send(from.elapsed().as_millis() as i64);
    });
    async move { up.await.unwrap_or_default() }
}

fn refusal(code: u32) -> String {
    match code {
        MMSYSERR_BADDEVICEID | MMSYSERR_NODRIVER => "No microphone was found.",
        MMSYSERR_ALLOCATED => "Another program is using the microphone.",
        _ => "Windows would not open the microphone. Check that desktop apps may use it in Windows Settings, Privacy & security, Microphone.",
    }
    .into()
}

/// How many bytes one piece is.
fn piece_of(rate: u32) -> usize {
    (rate * LONG / 1_000) as usize * 2
}

fn shape_of(rate: u32) -> WAVEFORMATEX {
    WAVEFORMATEX { wFormatTag: WAVE_FORMAT_PCM as u16, nChannels: 1, nSamplesPerSec: rate, nAvgBytesPerSec: rate * 2, nBlockAlign: 2, wBitsPerSample: 16, cbSize: 0 }
}

/// Record until it is told to end, and give the samples. `opened` hears whether it began.
fn record(take: &Take, opened: oneshot::Sender<Result<(), String>>) -> Vec<u8> {
    let mut said = Vec::new();
    hear(RATE, take, opened, |piece| {
        said.extend(piece);
        said.len() < MOST
    });
    said
}

/// Give each piece of what the microphone hears, until it is told to end or `each` has had enough.
fn hear(rate: u32, take: &Take, opened: oneshot::Sender<Result<(), String>>, mut each: impl FnMut(Vec<u8>) -> bool) {
    let long = piece_of(rate);
    if unsafe { waveInGetNumDevs() } == 0 {
        let _ = opened.send(Err(refusal(MMSYSERR_NODRIVER)));
        return;
    }
    let shape = shape_of(rate);
    let mut mic = HWAVEIN::default();
    let code = unsafe { waveInOpen(Some(&raw mut mic), WAVE_MAPPER, &raw const shape, None, None, CALLBACK_NULL) };
    if code != 0 {
        let _ = opened.send(Err(refusal(code)));
        return;
    }

    // Windows writes in both of these while it records, so they are only reached through their addresses.
    let mut sound = vec![0u8; long * PIECES];
    let mut heads = vec![WAVEHDR::default(); PIECES];
    let (sounds, first) = (sound.as_mut_ptr(), heads.as_mut_ptr());
    let size = size_of::<WAVEHDR>() as u32;
    let head = |n: usize| unsafe { first.add(n) };
    let give = |n: usize| unsafe { waveInAddBuffer(mic, head(n), size) };
    // What is in a piece Windows is done with. It is taken once.
    let taken = |n: usize| unsafe {
        let flags = (&raw const (*head(n)).dwFlags).read_volatile();
        (flags & WHDR_DONE != 0).then(|| {
            let full = (&raw const (*head(n)).dwBytesRecorded).read_volatile() as usize;
            (*head(n)).dwBytesRecorded = 0;
            std::slice::from_raw_parts(sounds.add(n * long), full.min(long)).to_vec()
        })
    };

    let mut code = 0;
    for n in 0..PIECES {
        unsafe {
            (*head(n)).lpData = PSTR(sounds.add(n * long));
            (*head(n)).dwBufferLength = long as u32;
            code = code.max(waveInPrepareHeader(mic, head(n), size));
        }
        code = code.max(give(n));
    }
    if code == 0 {
        code = unsafe { waveInStart(mic) };
    }
    let _ = opened.send(if code == 0 { Ok(()) } else { Err(refusal(code)) });

    let (mut next, mut more) = (0, true);
    while code == 0 && !take.end.load(Relaxed) && more {
        let Some(piece) = taken(next) else {
            thread::sleep(LOOK);
            continue;
        };
        take.level.store(loudness(&piece).to_bits(), Relaxed);
        more = each(piece);
        // A microphone that was pulled out takes no more.
        code = give(next);
        next = (next + 1) % PIECES;
    }
    // It hands back every piece, the one it was in the middle of too.
    unsafe { waveInReset(mic) };
    for n in 0..PIECES {
        if let Some(rest) = taken((next + n) % PIECES).filter(|rest| !rest.is_empty()) {
            each(rest);
        }
        unsafe { waveInUnprepareHeader(mic, head(n), size) };
    }
    if unsafe { waveInClose(mic) } != 0 {
        // Windows may still write in them.
        std::mem::forget((sound, heads));
    }
}

// ---- a conversation ----

pub fn talks() -> bool {
    true
}

/// What the thread that speaks and the window tell each other.
#[derive(Default)]
struct Mouth {
    end: AtomicBool,
    cut: AtomicBool,
    /// It speaks, or did until just now: a room rings on.
    busy: AtomicBool,
    waiting: Mutex<VecDeque<u8>>,
    /// Bytes that Windows has and has not played yet.
    out: AtomicU32,
    level: AtomicU32,
    rate: AtomicU32,
}

impl Mouth {
    fn waiting(&self) -> std::sync::MutexGuard<'_, VecDeque<u8>> {
        self.waiting.lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub struct Wire {
    take: Arc<Take>,
    mouth: Arc<Mouth>,
    muted: Arc<AtomicBool>,
    tell: UnboundedSender<Result<Vec<u8>, String>>,
}

impl Wire {
    pub async fn open(tell: UnboundedSender<Result<Vec<u8>, String>>) -> Result<Self, String> {
        if unsafe { waveInGetNumDevs() } == 0 {
            return Err(refusal(MMSYSERR_NODRIVER));
        }
        Ok(Self { take: Default::default(), mouth: Default::default(), muted: Default::default(), tell })
    }

    pub fn start(&self, input: u32, output: u32) {
        self.mouth.rate.store(output, Relaxed);
        let (take, mouth, muted, tell) = (self.take.clone(), self.mouth.clone(), self.muted.clone(), self.tell.clone());
        let listen = move || {
            let (opened, mut open) = oneshot::channel();
            // Silence, and not nothing: the model waits for a pause to know that somebody has finished.
            hear(input, &take, opened, |piece| {
                let deaf = muted.load(Relaxed) || mouth.busy.load(Relaxed);
                tell.unbounded_send(Ok(if deaf { vec![0; piece.len()] } else { piece })).is_ok()
            });
            if let Ok(Some(Err(why))) = open.try_recv() {
                let _ = tell.unbounded_send(Err(why));
            } else if !take.end.load(Relaxed) {
                let _ = tell.unbounded_send(Err("The microphone went away.".into()));
            }
        };
        let (mouth, tell) = (self.mouth.clone(), self.tell.clone());
        let talk = move || {
            if !speak(output, &mouth) {
                let _ = tell.unbounded_send(Err("Windows would not open the speakers.".into()));
            }
        };
        let work: [(&str, Box<dyn FnOnce() + Send>); 2] = [("microphone", Box::new(listen)), ("voice", Box::new(talk))];
        for (name, work) in work {
            if let Err(why) = thread::Builder::new().name(name.into()).spawn(work) {
                let _ = self.tell.unbounded_send(Err(why.to_string()));
            }
        }
    }

    pub fn play(&self, sound: &[u8]) {
        self.mouth.waiting().extend(&sound[..sound.len() & !1]);
        self.mouth.busy.store(true, Relaxed);
    }

    pub fn silence(&self) {
        self.mouth.waiting().clear();
        self.mouth.cut.store(true, Relaxed);
    }

    pub fn mute(&self, on: bool) {
        self.muted.store(on, Relaxed);
    }

    pub fn ear(&self) -> f32 {
        if self.mouth.busy.load(Relaxed) { 0. } else { f32::from_bits(self.take.level.load(Relaxed)) }
    }

    pub fn mouth(&self) -> f32 {
        f32::from_bits(self.mouth.level.load(Relaxed))
    }

    pub fn left(&self) -> f32 {
        let bytes = self.mouth.waiting().len() as f32 + self.mouth.out.load(Relaxed) as f32;
        bytes * 500. / self.mouth.rate.load(Relaxed).max(1) as f32
    }
}

impl Drop for Wire {
    fn drop(&mut self) {
        self.take.end.store(true, Relaxed);
        self.mouth.end.store(true, Relaxed);
    }
}

/// Play what waits, until it is told to end. Gives whether it could.
fn speak(rate: u32, mouth: &Mouth) -> bool {
    /// How long after its last word the microphone stays shut.
    const RINGS: Duration = Duration::from_millis(250);
    let (long, shape) = (piece_of(rate), shape_of(rate));
    let mut out = HWAVEOUT::default();
    if unsafe { waveOutOpen(Some(&raw mut out), WAVE_MAPPER, &raw const shape, None, None, CALLBACK_NULL) } != 0 {
        return false;
    }
    // Windows reads these while it plays, so they are only reached through their addresses.
    let mut sound = vec![0u8; long * PIECES];
    let mut heads = vec![WAVEHDR::default(); PIECES];
    let (sounds, first) = (sound.as_mut_ptr(), heads.as_mut_ptr());
    let size = size_of::<WAVEHDR>() as u32;
    let head = |n: usize| unsafe { first.add(n) };
    let done = |n: usize| unsafe { (&raw const (*head(n)).dwFlags).read_volatile() } & WHDR_DONE != 0;
    let mut fine = true;
    for n in 0..PIECES {
        unsafe {
            (*head(n)).lpData = PSTR(sounds.add(n * long));
            (*head(n)).dwBufferLength = long as u32;
            fine &= waveOutPrepareHeader(out, head(n), size) == 0;
        }
    }

    // Which pieces are being played, in turn: each with its length and how loud it is.
    let mut flying: VecDeque<(usize, u32, f32)> = VecDeque::new();
    let (mut next, mut spoke) = (0, Instant::now());
    while fine && !mouth.end.load(Relaxed) {
        if mouth.cut.swap(false, Relaxed) {
            // It hands back every piece, played or not.
            unsafe { waveOutReset(out) };
        }
        while let Some((_, bytes, _)) = flying.front().copied().filter(|(n, ..)| done(*n)) {
            flying.pop_front();
            mouth.out.fetch_sub(bytes, Relaxed);
        }
        while flying.len() < PIECES {
            let piece: Vec<u8> = {
                let mut waiting = mouth.waiting();
                let bytes = waiting.len().min(long);
                let piece: Vec<u8> = waiting.drain(..bytes).collect();
                // Counted here before it is gone from there, or it would seem to have ended in between.
                mouth.out.fetch_add(piece.len() as u32, Relaxed);
                piece
            };
            if piece.is_empty() {
                break;
            }
            let code = unsafe {
                std::ptr::copy_nonoverlapping(piece.as_ptr(), sounds.add(next * long), piece.len());
                (*head(next)).dwBufferLength = piece.len() as u32;
                waveOutWrite(out, head(next), size)
            };
            if code != 0 {
                mouth.out.fetch_sub(piece.len() as u32, Relaxed);
                fine = false;
                break;
            }
            flying.push_back((next, piece.len() as u32, loudness(&piece)));
            next = (next + 1) % PIECES;
        }
        mouth.level.store(flying.front().map_or(0., |f| f.2).to_bits(), Relaxed);
        if !flying.is_empty() {
            spoke = Instant::now();
        }
        let waits = !mouth.waiting().is_empty();
        mouth.busy.store(waits || !flying.is_empty() || spoke.elapsed() < RINGS, Relaxed);
        thread::sleep(LOOK);
    }
    unsafe { waveOutReset(out) };
    for n in 0..PIECES {
        unsafe { waveOutUnprepareHeader(out, head(n), size) };
    }
    if unsafe { waveOutClose(out) } != 0 {
        std::mem::forget((sound, heads));
    }
    fine
}
