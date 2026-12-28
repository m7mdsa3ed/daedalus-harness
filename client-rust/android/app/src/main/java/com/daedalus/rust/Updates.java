package com.daedalus.rust;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import androidx.core.content.FileProvider;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Keeps the app up to date (`droid/notices.rs`). Nearly every release only changes the Rust, which is one library: a
 * newer one is brought in and loaded at the next start in place of the APK's. When what is around it has to change the
 * APK is brought in, and Android asks before it installs it.
 *
 * All of it is out here and not in the library, so a library that is broken can still be replaced. There is one for the
 * process, and everything but `state` happens on the main thread.
 */
final class Updates {

    /** The only package releases are for. A test build beside it has a suffix, and is built by hand. */
    private static final String RELEASED = "com.daedalus.rust";
    private static final long FIRST = 5_000;
    private static final long AGAIN = 6 * 60 * 60 * 1_000;
    /** How long a new build has, in front of the reader, to show that it starts. */
    private static final long TRIAL = 30_000;
    /** How long it has to go on after its first frame to be kept. */
    private static final long KEPT = 5_000;
    private static final int QUIET = 30_000;

    private static final ExecutorService WORK = Executors.newSingleThreadExecutor();

    private static Updates updates;

    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final File downloads;
    /** Null when none are kept. */
    private Builds builds;
    private int wrapper;

    private volatile String state;
    private String stage;
    /** An APK that is here and checked. */
    private File apk;
    private long looked = -AGAIN;

    private final Runnable look = () -> look(false);
    private final Runnable late = () -> failed("It took too long.");

    // `versionCode`: its successor is Android 9's, and this runs on 8.
    @SuppressWarnings("deprecation")
    private Updates(Context context) {
        this.context = context;
        downloads = new File(context.getCacheDir(), "updates");
        if (!context.getPackageName().equals(RELEASED)) {
            put("never", "", "This is a test build, which does not update itself.");
            return;
        }
        try {
            PackageInfo own = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            wrapper = own.versionCode;
            Builds found = new Builds(new File(context.getFilesDir(), "builds"), BuildConfig.VERSION_NAME, String.valueOf(own.lastUpdateTime));
            found.start();
            builds = found;
        } catch (IOException | PackageManager.NameNotFoundException e) {
            Log.w("Daedalus", "updates: " + e.getMessage());
        }
        if (BuildConfig.UPDATE_URL.isEmpty()) {
            put("never", "", "This build has no address to update from.");
        } else if (builds == null) {
            put("never", "", "This phone has no room to keep an update.");
        } else if (!builds.refused().isEmpty()) {
            put("reverted", builds.refused(), "");
        } else {
            put("idle", "", "");
        }
    }

    /** The downloaded library to load in place of the APK's, or null. Asked once for the process, before the app starts. */
    static String library(Context context) {
        updates = new Updates(context.getApplicationContext());
        File library = updates.builds == null ? null : updates.builds.library();
        return library == null ? null : library.getPath();
    }

    /** The library `library` named did not load, and the APK's is loaded instead. */
    static void unloadable(Context context, String why) {
        String version = updates.builds.version();
        Log.w("Daedalus", "version " + version + " did not load: " + why);
        try {
            updates.builds.broken();
        } catch (IOException e) {
            Log.w("Daedalus", "updates: " + e.getMessage());
        }
        updates.put("reverted", version, "");
    }

    /** The app's first frame is on the screen. Said once for the process. */
    static void drawn(Context context) {
        updates.main.postDelayed(updates::started, KEPT);
    }

    /** Called for each activity, before anything of it is used. */
    static void attach(Activity made) {
        Bridge.listen(new Bridge.Listener() {
            @Override
            public void onResume(Activity activity) {
                updates.resume();
            }

            @Override
            public void onPause(Activity activity) {
                updates.pause();
            }
        });
    }

    // What the app calls.

    /** How it stands, as the JSON of `update::Said`. Each change is also sent as `update`. */
    static String state(Activity activity, String text, byte[] bytes) {
        return updates.state;
    }

    static String look(Activity activity, String text, byte[] bytes) {
        updates.main.post(() -> updates.look(true));
        return null;
    }

    static String take(Activity activity, String text, byte[] bytes) {
        updates.main.post(updates::take);
        return null;
    }

    private void resume() {
        if (stage.equals("never")) return;
        main.removeCallbacks(late);
        if (builds.onTrial()) main.postDelayed(late, TRIAL);
        main.removeCallbacks(look);
        main.postDelayed(look, Math.max(FIRST, looked + AGAIN - SystemClock.elapsedRealtime()));
    }

    private void pause() {
        main.removeCallbacks(look);
        main.removeCallbacks(late);
    }

    /** `asked`: by the reader, who may also give one that did not start another try. */
    private void look(boolean asked) {
        if (stage.equals("never") || stage.equals("looking") || stage.equals("fetching") || stage.equals("ready") || stage.equals("install")) return;
        main.removeCallbacks(look);
        main.postDelayed(look, AGAIN);
        ConnectivityManager network = context.getSystemService(ConnectivityManager.class);
        if (!asked && network.getRestrictBackgroundStatus() == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED) return;
        looked = SystemClock.elapsedRealtime();
        put("looking", "", "");
        String running = builds.version();
        String refused = asked ? "" : builds.refused();
        WORK.execute(() -> {
            try {
                Release release = Release.read(manifest(), BuildConfig.UPDATE_KEY);
                if (!release.isNewerThan(running)) {
                    main.post(() -> put("newest", "", ""));
                } else if (release.version.equals(refused)) {
                    main.post(() -> put("reverted", refused, ""));
                } else {
                    main.post(() -> put("fetching", release.version, ""));
                    fetch(release);
                }
            } catch (IOException | Release.Refused e) {
                Log.w("Daedalus", "update: " + e);
                String why = e instanceof Release.Refused || e instanceof Said ? e.getMessage() : "The update address can't be reached.";
                main.post(() -> put("failed", "", why));
            }
        });
    }

    private void fetch(Release release) throws IOException {
        Builds.delete(downloads);
        if (!downloads.mkdirs()) throw new Said("There is no folder to download into.");
        // The manifest calls the library's zip `web`, as it was for the apps before this one.
        boolean library = release.wrapper <= wrapper;
        File file = download(library ? release.web : release.apk);
        if (!library) {
            main.post(() -> {
                apk = file;
                put("install", release.version, "");
            });
            return;
        }
        try {
            builds.unpack(file, release.version);
        } catch (IOException e) {
            throw new Said(e.getMessage());
        } finally {
            file.delete();
        }
        main.post(() -> {
            try {
                builds.next(release.version);
                put("ready", release.version, "");
            } catch (IOException e) {
                put("failed", "", e.getMessage());
            }
        });
    }

    /** The reader said yes. */
    private void take() {
        if (stage.equals("install")) {
            Uri file = FileProvider.getUriForFile(context, context.getPackageName() + ".files", apk);
            Intent install = new Intent(Intent.ACTION_VIEW).setDataAndType(file, "application/vnd.android.package-archive");
            try {
                context.startActivity(install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK));
            } catch (ActivityNotFoundException e) {
                put("failed", "", "This phone has nothing to install an app with.");
            }
        } else if (stage.equals("ready")) {
            // The next start opens it.
            restart();
        }
    }

    /** The app has drawn, and has gone on for a while since. */
    private void started() {
        if (builds == null || !builds.onTrial()) return;
        main.removeCallbacks(late);
        try {
            builds.started();
        } catch (IOException e) {
            Log.w("Daedalus", "updates: " + e.getMessage());
        }
    }

    /** The app has not drawn in time. Only one on trial is given up for that. */
    private void failed(String why) {
        if (builds == null || !builds.onTrial()) return;
        Log.w("Daedalus", "version " + builds.version() + " did not start: " + why);
        try {
            builds.failed();
        } catch (IOException e) {
            Log.w("Daedalus", "updates: " + e.getMessage());
        }
        restart();
    }

    private void restart() {
        context.startActivity(new Intent(context, Restart.class).putExtra(Restart.PID, Process.myPid()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    private void put(String stage, String version, String why) {
        this.stage = stage;
        Map<String, String> said = new HashMap<>();
        said.put("stage", stage);
        said.put("version", version);
        said.put("why", why);
        state = new JSONObject(said).toString();
        Bridge.send("update", state, null);
    }

    /** One whose words are for the reader. */
    private static final class Said extends IOException {

        Said(String why) {
            super(why);
        }
    }

    private static byte[] manifest() throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        receive("client-rust-android.json", 100_000, out);
        return out.toByteArray();
    }

    private File download(Release.Part part) throws IOException {
        File file = new File(downloads, part.file);
        String hash;
        try (OutputStream out = new FileOutputStream(file)) {
            hash = receive(part.file, part.size, out);
        }
        if (file.length() == part.size && hash.equals(part.sha256)) return file;
        file.delete();
        throw new Said("The download is not the file that was signed.");
    }

    /** Writes down what the address answers, no more of it than there should be, and says its hash. */
    private static String receive(String name, long most, OutputStream out) throws IOException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(BuildConfig.UPDATE_URL.replaceAll("/+$", "") + "/" + name).openConnection();
        connection.setConnectTimeout(QUIET);
        connection.setReadTimeout(QUIET);
        connection.setUseCaches(false);
        try {
            int status = connection.getResponseCode();
            if (status != 200) throw new Said("The update address answered " + status + ".");
            try (InputStream in = new DigestInputStream(connection.getInputStream(), digest)) {
                byte[] some = new byte[1 << 16];
                long held = 0;
                for (int n; (n = in.read(some)) > 0; ) {
                    held += n;
                    if (held > most) throw new Said("The update address sent more than it should.");
                    out.write(some, 0, n);
                }
            }
        } finally {
            connection.disconnect();
        }
        StringBuilder hash = new StringBuilder();
        for (byte b : digest.digest()) hash.append(String.format(Locale.ROOT, "%02x", b));
        return hash.toString();
    }
}
