#!/usr/bin/env bash
# The native Android app (gpui-mobile). Needs ANDROID_NDK_HOME, the aarch64-linux-android Rust
# target, an SDK with platform 36 and JDK 21.
#
#   scripts/android.sh                        the test build: its own package, beside the WebView one
#   DAEDALUS_APP_SUFFIX= scripts/android.sh   the app under its real id, which replaces the WebView one
#
# DAEDALUS_UPDATE_URL is written into the app when it is set, and without it an app never looks for updates.
# The app under its real id takes it from ../deprecated/client/.env too; the test build never does.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${ANDROID_NDK_HOME:?set it to an NDK r25 or newer}"
# The one a distribution installs is often without a platform, so the first that has it is taken.
sdk=
for dir in "${ANDROID_HOME:-}" "$HOME/android-sdk" "$HOME/Android/Sdk"; do
  if [ -n "$dir" ] && [ -d "$dir/platforms/android-36" ]; then sdk=$dir; break; fi
done
[ -n "$sdk" ] || { echo "No Android SDK with platform 36. Set ANDROID_HOME to one." >&2; exit 1; }
export ANDROID_HOME=$sdk ANDROID_SDK_ROOT=$sdk
export JAVA_HOME=${JAVA_HOME:-/usr/lib/jvm/java-21-openjdk-amd64}
bin=$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$bin/aarch64-linux-android26-clang
export CC_aarch64_linux_android=$bin/aarch64-linux-android26-clang
export CXX_aarch64_linux_android=$bin/aarch64-linux-android26-clang++
export AR_aarch64_linux_android=$bin/llvm-ar
target=${CARGO_TARGET_DIR:-$PWD/target/android}

cargo rustc --release --lib --target aarch64-linux-android --target-dir "$target" --crate-type cdylib

export DAEDALUS_JNI_LIBS=$target/jniLibs
mkdir -p "$DAEDALUS_JNI_LIBS/arm64-v8a"
so=$DAEDALUS_JNI_LIBS/arm64-v8a/libdaedalus_client.so
cp "$target/aarch64-linux-android/release/libdaedalus_client.so" "$so"
"$bin/llvm-strip" --strip-unneeded "$so"

export DAEDALUS_GRADLE_BUILD=${DAEDALUS_GRADLE_BUILD:-$target/gradle}
export DAEDALUS_APP_SUFFIX=${DAEDALUS_APP_SUFFIX-.gpui}
if [ -z "$DAEDALUS_APP_SUFFIX" ]; then
  if [ -z "${DAEDALUS_UPDATE_URL:-}" ] && [ -f ../deprecated/client/.env ]; then
    DAEDALUS_UPDATE_URL=$(set +u; . ../deprecated/client/.env; printf %s "${DAEDALUS_UPDATE_URL:-}")
  fi
  export DAEDALUS_UPDATE_URL=${DAEDALUS_UPDATE_URL:-}
  [ -n "$DAEDALUS_UPDATE_URL" ] || echo "DAEDALUS_UPDATE_URL is not set: this build will never update itself." >&2
fi
android/gradlew -p android --project-cache-dir "$target/gradle-cache" assembleDebug
echo "$DAEDALUS_GRADLE_BUILD/outputs/apk/debug/app-debug.apk"
