//! The Daedalus Harness client on GPUI. The app itself is the library, which Android loads by itself.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

fn main() {
    #[cfg(not(target_os = "android"))]
    daedalus_client::run();
}
