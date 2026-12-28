//! The time that what is drawn reads: springs, fades and pauses. `web_time`'s own, but in a test `pass` moves it
//! on, so that a test sees every frame of a movement without waiting for it.

#[cfg(not(test))]
pub use web_time::Instant;

#[cfg(test)]
pub use pretended::{Instant, pass};

#[cfg(test)]
mod pretended {
    use std::{
        cell::Cell,
        ops::{Add, Sub},
        time::Duration,
    };

    thread_local! {
        /// Each test has a thread of its own, and draws on it.
        static AHEAD: Cell<Duration> = const { Cell::new(Duration::ZERO) };
    }

    /// As good as a sleep of so many milliseconds to whatever reads `Instant` on this thread.
    pub fn pass(ms: u64) {
        AHEAD.set(AHEAD.get() + Duration::from_millis(ms));
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
    pub struct Instant(web_time::Instant);

    impl Instant {
        pub fn now() -> Self {
            Self(web_time::Instant::now() + AHEAD.get())
        }
        pub fn elapsed(&self) -> Duration {
            Self::now() - *self
        }
        pub fn duration_since(&self, earlier: Self) -> Duration {
            self.0.duration_since(earlier.0)
        }
    }

    impl Add<Duration> for Instant {
        type Output = Self;
        fn add(self, by: Duration) -> Self {
            Self(self.0 + by)
        }
    }

    impl Sub for Instant {
        type Output = Duration;
        fn sub(self, earlier: Self) -> Duration {
            self.duration_since(earlier)
        }
    }
}
