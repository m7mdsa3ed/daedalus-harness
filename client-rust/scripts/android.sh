#!/usr/bin/env bash
# The Android app: the web build in a WebView. Needs an Android SDK with platform 36, JDK 21 and the
# React client's node_modules, which hold Capacitor.
#
#   scripts/android.sh             build it
#   scripts/android.sh --install   and put it on the phone adb sees
#   scripts/android.sh --quick     the web files without the slow optimizations, for trying a change
set -euo pipefail
cd "$(dirname "$0")/.."

flags=(--release)
install=
for arg in "$@"; do
  case $arg in
    --quick) flags=(--cargo-profile quick) ;;
    --install) install=1 ;;
    *) echo "Unknown flag: $arg" >&2; exit 1 ;;
  esac
done

export PATH="$HOME/.cargo/bin:$PATH"
# The one a distribution installs is often without a platform, so the first that has it is taken.
sdk=
for dir in "${ANDROID_HOME:-}" "$HOME/android-sdk" "$HOME/Android/Sdk"; do
  if [ -n "$dir" ] && [ -d "$dir/platforms/android-36" ]; then sdk=$dir; break; fi
done
[ -n "$sdk" ] || { echo "No Android SDK with platform 36. Set ANDROID_HOME to one." >&2; exit 1; }
export ANDROID_HOME=$sdk ANDROID_SDK_ROOT=$sdk
[ -d ../deprecated/client/node_modules/@capacitor/android ] || { echo "Run pnpm install in deprecated/client/ first." >&2; exit 1; }
if [ -z "${JAVA_HOME:-}" ] && [ -d /usr/lib/jvm/java-21-openjdk-amd64 ]; then
  export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
fi

# Without the address an app never looks for updates, and one put on a phone from here would stay as it is.
if [ -z "${DAEDALUS_UPDATE_URL:-}" ] && [ -f ../deprecated/client/.env ]; then
  DAEDALUS_UPDATE_URL=$(set +u; . ../deprecated/client/.env; printf %s "${DAEDALUS_UPDATE_URL:-}")
fi
export DAEDALUS_UPDATE_URL=${DAEDALUS_UPDATE_URL:-}
[ -n "$DAEDALUS_UPDATE_URL" ] || echo "DAEDALUS_UPDATE_URL is not set: this build will never update itself." >&2

# In a folder of its own: a dev server that is open builds in the usual one, and each takes the
# other's result away.
CARGO_TARGET_DIR=$PWD/target/android trunk build "${flags[@]}" --dist target/android-dist

assets=android/app/src/main/assets
rm -rf "$assets"
mkdir -p "$assets"
cp -r target/android-dist "$assets/public"
cp android/capacitor.config.json "$assets/"
echo '[]' > "$assets/capacitor.plugins.json"

../deprecated/client/android/gradlew -p android assembleDebug
apk=android/app/build/outputs/apk/debug/app-debug.apk
echo "$PWD/$apk"
if [ -n "$install" ]; then "$ANDROID_HOME/platform-tools/adb" install -r "$apk"; fi
