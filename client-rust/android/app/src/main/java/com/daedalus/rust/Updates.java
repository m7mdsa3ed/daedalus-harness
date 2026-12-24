package com.daedalus.rust;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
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
 * Keeps the app up to date. Nearly every release only changes the web files, and those are swapped in place. When the
 * wrapper itself has to change the APK is brought in, and Android asks before it installs it.
 *
 * All of it is out here and not in the page, so a page that is broken can still be replaced.
 */
final class Updates {

    /** What of this the activity does. */
    interface Host {
        /** Open the web files in this folder, or the APK's own when there is none. */
        void open(File folder);

        void tell(String state);
    }

    private static final long FIRST = 5_000;
    private static final long AGAIN = 6 * 60 * 60 * 1_000;
    /** How long a new build has, in front of the reader, to show that it starts. */
    private static final long TRIAL = 30_000;
    private static final int QUIET = 30_000;

    /** One for the process: an activity that is made anew must not download beside the last one. */
    private static final ExecutorService WORK = Executors.newSingleThreadExecutor();

    private final Context context;
    private final Host host;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final File downloads;
    /** Null when this phone would not keep any. */
    private Builds builds;
    private int wrapper;

    private volatile String state;
    private String stage;
    /** An APK that is here and checked. */
    private File apk;
    private long looked = -AGAIN;
    private boolean closed;

    private final Runnable look = () -> look(false);
    private final Runnable late = () -> failed("It took too long.");

    Updates(Context context, Host host) {
        this.context = context;
        this.host = host;
        downloads = new File(context.getCacheDir(), "updates");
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

    File folder() {
        return builds == null ? null : builds.folder();
    }

    /** What the page draws. Asked from the page's own thread. */
    String state() {
        return state;
    }

    void resume() {
        if (stage.equals("never")) return;
        watch();
        main.postDelayed(look, Math.max(FIRST, looked + AGAIN - SystemClock.elapsedRealtime()));
    }

    void pause() {
        main.removeCallbacks(look);
        main.removeCallbacks(late);
    }

    void close() {
        closed = true;
        pause();
    }

    /** `asked`: by the reader, who may also give one that did not start another try. */
    void look(boolean asked) {
        if (closed || stage.equals("never") || stage.equals("looking") || stage.equals("fetching") || stage.equals("ready") || stage.equals("install")) return;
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
                    then(() -> put("newest", "", ""));
                } else if (release.version.equals(refused)) {
                    then(() -> put("reverted", refused, ""));
                } else {
                    then(() -> put("fetching", release.version, ""));
                    fetch(release);
                }
            } catch (IOException | Release.Refused e) {
                Log.w("Daedalus", "update: " + e);
                String why = e instanceof Release.Refused || e instanceof Said ? e.getMessage() : "The update address can't be reached.";
                then(() -> put("failed", "", why));
            }
        });
    }

    private void fetch(Release release) throws IOException {
        Builds.delete(downloads);
        if (!downloads.mkdirs()) throw new Said("There is no folder to download into.");
        boolean web = release.wrapper <= wrapper;
        File file = download(web ? release.web : release.apk);
        if (!web) {
            then(() -> {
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
        then(() -> {
            try {
                builds.next(release.version);
                put("ready", release.version, "");
            } catch (IOException e) {
                put("failed", "", e.getMessage());
            }
        });
    }

    /** The reader said yes. */
    void take() {
        if (closed) return;
        if (stage.equals("install")) {
            Uri file = FileProvider.getUriForFile(context, context.getPackageName() + ".updates", apk);
            Intent install = new Intent(Intent.ACTION_VIEW).setDataAndType(file, "application/vnd.android.package-archive");
            try {
                context.startActivity(install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
            } catch (ActivityNotFoundException e) {
                put("failed", "", "This phone has nothing to install an app with.");
            }
        } else if (stage.equals("ready")) {
            try {
                builds.take();
            } catch (IOException e) {
                put("failed", "", e.getMessage());
                return;
            }
            put("idle", "", "");
            host.open(builds.folder());
            watch();
        }
    }

    /** The page has drawn, and has gone on for a while since. */
    void started() {
        if (builds == null || !builds.onTrial()) return;
        main.removeCallbacks(late);
        try {
            builds.started();
        } catch (IOException e) {
            Log.w("Daedalus", "updates: " + e.getMessage());
        }
    }

    /** The page says it cannot go on, or has said nothing. Only one on trial is given up for that. */
    void failed(String why) {
        if (closed || builds == null || !builds.onTrial()) return;
        main.removeCallbacks(late);
        String version = builds.version();
        Log.w("Daedalus", "version " + version + " did not start: " + why);
        try {
            builds.failed();
        } catch (IOException e) {
            Log.w("Daedalus", "updates: " + e.getMessage());
        }
        put("reverted", version, "");
        host.open(builds.folder());
    }

    private void watch() {
        main.removeCallbacks(late);
        if (builds.onTrial()) main.postDelayed(late, TRIAL);
    }

    private void then(Runnable next) {
        main.post(() -> {
            if (!closed) next.run();
        });
    }

    private void put(String stage, String version, String why) {
        this.stage = stage;
        Map<String, String> said = new HashMap<>();
        said.put("stage", stage);
        said.put("version", version);
        said.put("why", why);
        state = new JSONObject(said).toString();
        host.tell(state);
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
