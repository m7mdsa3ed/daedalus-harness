//! What only the Android app has. `MainActivity.java` starts it and tells it what only Java hears; `web` gives the
//! rest of the app the names it already calls, and the others are each one of the phone's own things.

pub mod bridge;
pub mod files;
pub mod notices;
pub mod panels;
pub mod sound;
pub mod web;

use gpui_mobile::android::{host, jni as activity};
use jni::{
    Env, EnvUnowned,
    errors::ThrowRuntimeExAndDefault,
    objects::{JClass, JFloatArray, JIntArray, JObject, JString},
    sys::{jboolean, jfloat, jint, jlong},
};
use std::sync::{Arc, Once};

/// The one `Cargo.toml` builds: rustls's other provider would add a CMake build of its own to the NDK's.
#[allow(deprecated)]
fn provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}

pub fn tls() -> rustls::ClientConfig {
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    rustls::ClientConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()
        .expect("ring has the default TLS versions")
        .with_root_certificates(roots)
        .with_no_client_auth()
}

/// The app never comes in this way, but `gpui-mobile` links `android-activity`, which wants the symbol.
#[unsafe(no_mangle)]
fn android_main(_: android_activity::AndroidApp) {}

/// A native method's body: what it cannot do is thrown into Java, and a panic never crosses into it.
fn within<'local, T: Default>(env: &mut EnvUnowned<'local>, run: impl FnOnce(&mut Env<'local>) -> jni::errors::Result<T>) -> T {
    env.with_env(run).resolve::<ThrowRuntimeExAndDefault>()
}

/// Each time an activity is made. What is for the process is done the first time.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeCreate<'local>(mut env: EnvUnowned<'local>, _: JClass<'local>, made: JObject<'local>, files: JString<'local>) {
    within(&mut env, |env| {
        let files = files.try_to_string(env)?;
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            android_logger::init_once(android_logger::Config::default().with_max_level(log::LevelFilter::Info).with_tag("daedalus"));
            activity::install_panic_hook();
            // Where settings and threads are kept: a phone has none of the folders a desktop goes by.
            // SAFETY: the app has not started a thread of its own yet.
            unsafe { std::env::set_var("DAEDALUS_CLIENT_DIR", files) };
            if provider().install_default().is_err() {
                log::warn!("a TLS provider was in place already");
            }
        });
        if let Err(error) = activity::set_host_activity(env, &made) {
            log::error!("the activity could not be kept: {error}");
        }
        Ok(())
    })
}

/// Start the thread GPUI runs on, which outlives every activity. Only the first call does anything.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeStart(_: EnvUnowned, _: JClass) {
    host::start_with_assets(crate::assets::Assets, crate::launch);
}

/// A surface was made, or has another size.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeSurface<'local>(mut env: EnvUnowned<'local>, _: JClass<'local>, surface: JObject<'local>, scale: jfloat) {
    within(&mut env, |env| {
        // SAFETY: both are of the call in progress, and the window takes its own hold on the surface.
        match unsafe { ndk::native_window::NativeWindow::from_surface(env.get_raw().cast(), surface.as_raw().cast()) } {
            Some(window) => host::surface_created(window, scale),
            None => log::error!("the surface has no window"),
        }
        Ok(())
    })
}

/// Waits until nothing draws on it any more.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeSurfaceGone(_: EnvUnowned, _: JClass) {
    host::surface_destroyed();
}

/// Whether it is on the screen, and so to be drawn.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeActive(_: EnvUnowned, _: JClass, active: jboolean) {
    if active { host::resumed() } else { host::paused() }
}

/// A whole `MotionEvent`: each pointer's id, and its place as two numbers in the surface's own pixels.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeTouch<'local>(mut env: EnvUnowned<'local>, _: JClass<'local>, action: jint, index: jint, ids: JIntArray<'local>, places: JFloatArray<'local>) -> jboolean {
    within(&mut env, |env| {
        let mut held = vec![0; ids.len(env)?];
        ids.get_region(env, 0, &mut held)?;
        let mut at = vec![0.; held.len() * 2];
        places.get_region(env, 0, &mut at)?;
        let pointers: Vec<_> = held.iter().zip(at.chunks_exact(2)).map(|(&id, at)| host::Pointer { id, x: at[0], y: at[1] }).collect();
        Ok(host::motion_event(action as u32, index as usize, &pointers))
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeKey(_: EnvUnowned, _: JClass, code: jint, action: jint, meta: jint, unicode: jint) {
    host::key(code, action, meta, unicode.max(0) as u32);
}

/// A mouse, a trackpad's pointer or a hovering pen, in the surface's own pixels.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeMouse(_: EnvUnowned, _: JClass, kind: jint, x: jfloat, y: jfloat, button: jint, across: jfloat, along: jfloat, meta: jint) {
    host::mouse(host::Mouse { kind, x, y, button, wheel: (across, along), meta_state: meta });
}

/// What the keyboard wrote (`Ime.java`).
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeIme<'local>(mut env: EnvUnowned<'local>, _: JClass<'local>, session: jlong, kind: jint, text: JString<'local>, start: jint, end: jint) {
    within(&mut env, |env| {
        host::ime_event(session as u64, kind, text.try_to_string(env)?, start.max(0) as usize, end.max(0) as usize);
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeNight(_: EnvUnowned, _: JClass, dark: jboolean) {
    host::night(dark);
}

/// What the bars and a cutout take of the window, in its own pixels.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeInsets(_: EnvUnowned, _: JClass, left: jint, top: jint, right: jint, bottom: jint) {
    host::insets(left, top, right, bottom);
}

/// Whether a screen reader, or anything else that reads the tree, is connected.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_MainActivity_nativeA11yClients(_: EnvUnowned, _: JClass, connected: jboolean) {
    host::a11y_clients(connected);
}
