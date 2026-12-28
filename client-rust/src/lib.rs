//! The Daedalus Harness client on GPUI. One crate, two targets: a desktop app and a web page.

mod alive;
mod appearance;
mod arrivals;
mod asides;
mod asks;
mod assets;
mod assistant;
mod board;
mod builder;
mod browser;
mod browser_input;
mod cache;
mod caption;
mod changes;
mod cheatsheet;
mod chips;
mod coming;
mod compat;
mod composer;
mod config;
mod connect;
mod cursor;
mod details;
mod disk;
mod dock;
#[cfg(target_os = "android")]
mod droid;
mod float;
mod flow;
mod fold;
mod frames;
mod folder;
mod graph;
mod ide;
mod gesture;
mod groups;
mod hints;
mod inbox;
mod instant;
mod keys;
mod landing;
mod lang;
mod library;
mod live;
mod local;
mod look;
mod mcp;
mod model_list;
mod motion;
mod net;
mod openui;
mod pages;
mod palette;
mod panel;
mod panes;
mod perf;
mod plan;
mod platform;
mod prefs;
mod project;
mod project_rail;
mod push;
mod rail;
#[cfg(any(windows, target_family = "wasm", target_os = "android"))]
mod recorder;
mod records;
mod refresh;
mod reported;
mod route;
mod server_settings;
mod settings;
mod sheet;
mod shell;
mod sidebar;
mod signals;
mod steps;
mod splits;
mod store;
mod stuck;
mod suggest;
mod tab_groups;
mod tabs;
mod terminal;
mod terminal_keys;
mod terminal_text;
mod theme;
mod thread;
mod thread_row;
mod thread_dock;
mod toast;
mod todos;
mod tools;
mod trace;
mod transcript;
mod ui;
mod update;
mod usage;
mod views;
mod voice;
#[cfg(target_family = "wasm")]
mod web;
// What the phone has of the same, under the same name.
#[cfg(target_os = "android")]
use droid::web;
mod webview;
mod wheel;
mod wire;
mod workflow;
mod zoom;

use gpui_kit::*;

#[cfg(target_family = "wasm")]
unsafe extern "C" {
    fn __wasm_call_ctors();
}

/// Android has no `main`: `droid` hands `launch` to a thread of its own.
#[cfg(not(target_os = "android"))]
pub fn run() {
    #[cfg(target_family = "wasm")]
    {
        // Called by nobody, the linker puts it at the start of everything the page can call, and all
        // that registers itself at launch did so again many times a frame.
        unsafe { __wasm_call_ctors() };
        gpui_kit::platform::web_init();
        // It logs at debug, and the shader compiler alone says thousands of lines at launch.
        log::set_max_level(log::LevelFilter::Warn);
    }
    #[cfg(not(target_family = "wasm"))]
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();

    #[cfg(target_family = "wasm")]
    let app = gpui_kit::platform::single_threaded_web();
    #[cfg(not(target_family = "wasm"))]
    let app = gpui_kit::platform::application();

    app.with_assets(assets::Assets).run(launch);
}

fn launch(cx: &mut App) {
    gpui_kit::init(cx);
    // Windows shows no notification from a program that has not said who it is.
    cx.set_app_identity("com.daedalus.client-rust", "Daedalus");
    ui::ON_MAC.store(cx.platform_info().is_mac(), std::sync::atomic::Ordering::Relaxed);
    assets::load_fonts(cx);
    prefs::init(cx);
    theme::apply(None, cx);
    store::init(cx);
    update::init(cx);
    let (calm, wraps) = (prefs::get(cx).calm_motion, prefs::get(cx).wrap_code);
    motion::set_calm(calm, cx);
    ui::set_wraps(wraps);
    keys::init(cx);
    hints::init(cx);
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::centered(None, size(px(1360.), px(860.)), cx)),
        window_min_size: Some(size(px(360.), px(480.))),
        titlebar: Some(TitlebarOptions { title: Some("Daedalus".into()), appears_transparent: cfg!(target_os = "windows"), ..Default::default() }),
        app_id: Some("daedalus-client".into()),
        ..Default::default()
    };
    gpui_kit::open_window(options, cx, |window, cx| {
        theme::apply(Some(window), cx);
        cx.new(|cx| shell::Shell::new(window, cx))
    })
    .detach_and_log_err(cx);
    cx.on_window_closed(|cx, _| {
        if cx.windows().is_empty() {
            cx.quit();
        }
    })
    .detach();
    cx.activate(true);
}
