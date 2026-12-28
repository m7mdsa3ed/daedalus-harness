//! The one channel between the app and its Java. `call` goes out to a static method, and what Java has to say comes
//! back through `Bridge.send` to whoever `listen`s for that kind of thing.

use futures::channel::mpsc::{UnboundedReceiver, unbounded};
use gpui_mobile::android::jni as activity;
use jni::{
    EnvUnowned,
    errors::ThrowRuntimeExAndDefault,
    jni_sig,
    objects::{JByteArray, JClass, JString, JValue},
    strings::JNIString,
    sys::jboolean,
};
use std::sync::{Mutex, atomic::Ordering};

/// What Java said. `text` and `bytes` are empty where it had none.
pub struct Said {
    pub kind: String,
    pub text: String,
    pub bytes: Vec<u8>,
}

struct Ear {
    kinds: &'static [&'static str],
    /// False once nobody waits for it.
    tell: Box<dyn Fn(&Said) -> bool + Send>,
}

static EARS: Mutex<Vec<Ear>> = Mutex::new(Vec::new());

/// Everything said of these kinds from now on, as `read` makes of it. Nothing is kept for one who was not listening,
/// so what may have been said before is asked for with `call`. `read` runs on the thread that said it.
pub fn listen<T: Send + 'static>(kinds: &'static [&'static str], read: impl Fn(&Said) -> T + Send + 'static) -> UnboundedReceiver<T> {
    let (tx, rx) = unbounded();
    EARS.lock().unwrap_or_else(|e| e.into_inner()).push(Ear { kinds, tell: Box::new(move |said| tx.unbounded_send(read(said)).is_ok()) });
    rx
}

/// Whether anybody heard it.
fn say(said: Said) -> bool {
    let mut heard = false;
    EARS.lock().unwrap_or_else(|e| e.into_inner()).retain(|ear| {
        if !ear.kinds.contains(&said.kind.as_str()) {
            return true;
        }
        let there = (ear.tell)(&said);
        heard |= there;
        there
    });
    heard
}

/// Run `static String method(Activity activity, String text, byte[] bytes)` of `com.daedalus.rust.<class>` and give
/// what it returned. It runs on this thread, which is not Android's own: whatever touches a view goes over to that.
pub fn call(class: &str, method: &str, text: &str, bytes: &[u8]) -> Option<String> {
    let said = activity::with_env(|env| {
        let made = activity::activity(env)?;
        let found = activity::find_app_class(env, &format!("com.daedalus.rust.{class}"))?;
        let answer = (|| {
            let (text, bytes) = (env.new_string(text)?, env.byte_array_from_slice(bytes)?);
            let answer = env
                .call_static_method(&found, JNIString::from(method), jni_sig!("(Landroid/app/Activity;Ljava/lang/String;[B)Ljava/lang/String;"), &[JValue::Object(&made), JValue::Object(&text), JValue::Object(&bytes)])?
                .l()?;
            if answer.is_null() {
                return Ok(None);
            }
            env.cast_local::<JString>(answer)?.try_to_string(env).map(Some)
        })();
        answer.map_err(|error: jni::errors::Error| {
            env.exception_describe();
            env.exception_clear();
            error.to_string()
        })
    });
    said.unwrap_or_else(|error| {
        log::warn!("{class}.{method}: {error}");
        None
    })
}

/// `Bridge.send`, from whatever thread Java is on.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_daedalus_rust_Bridge_nativeSaid<'local>(mut env: EnvUnowned<'local>, _: JClass<'local>, kind: JString<'local>, text: JString<'local>, bytes: JByteArray<'local>) -> jboolean {
    env.with_env(|env| -> jni::errors::Result<jboolean> {
        let said = Said { kind: kind.try_to_string(env)?, text: text.try_to_string(env)?, bytes: env.convert_byte_array(&bytes)? };
        // Kept here, so it is right before anybody asks.
        if said.kind == "visible" {
            super::web::HIDDEN.store(said.text == "0", Ordering::Relaxed);
        }
        Ok(say(said))
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
