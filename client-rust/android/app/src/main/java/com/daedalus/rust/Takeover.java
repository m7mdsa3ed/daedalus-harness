package com.daedalus.rust;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Takes over what the WebView app of this package kept: its page's `localStorage` has the keys of `storage.json`. It is
 * tried at each start until it has worked once, and what this app has kept in between stays. The old data is left
 * where it is.
 */
final class Takeover {

    /** The wrapper's page was here, so what it stored is this origin's. */
    private static final String ORIGIN = "http://localhost/";

    private static final String READ = "<script>const all = {}\n"
        + "for (let i = 0; i < localStorage.length; i++) all[localStorage.key(i)] = localStorage.getItem(localStorage.key(i))\n"
        + "app.kept(JSON.stringify(all))</script>";

    private Takeover() {}

    /**
     * Called once for the process, before the app reads anything it keeps (`storage.json` in the files folder).
     * `done` starts the app: call it on the main thread, whatever happened.
     */
    static void run(Activity activity, Runnable done) {
        File taken = new File(activity.getFilesDir(), "takeover.done");
        if (taken.exists()) {
            done.run();
            return;
        }
        // A WebView that was ever used has left its folder. Without one there is nothing to take, now or later.
        if (!new File(activity.getDataDir(), "app_webview").isDirectory()) {
            mark(taken);
            done.run();
            return;
        }
        try {
            new Reader(new WebView(activity), new File(activity.getFilesDir(), "storage.json"), taken, done);
        } catch (RuntimeException e) {
            Log.w("Daedalus", "what the old app kept was not read", e);
            done.run();
        }
    }

    private static void mark(File taken) {
        try {
            taken.createNewFile();
        } catch (IOException e) {
            Log.w("Daedalus", "the takeover was not noted down", e);
        }
    }

    /** `now` with what only `old` has: its other keys, and of its servers those at an address `now` has none of. */
    static String merge(String now, String old) throws JSONException {
        JSONObject all;
        try {
            all = new JSONObject(now);
        } catch (JSONException e) {
            // The app reads such a file as an empty one.
            all = new JSONObject();
        }
        JSONObject was = new JSONObject(old);
        for (Iterator<String> keys = was.keys(); keys.hasNext(); ) {
            String key = keys.next();
            if (!all.has(key)) all.put(key, was.get(key));
            else if (key.equals("daedalus.servers")) all.put(key, servers(all.getString(key), was.getString(key)));
        }
        return all.toString();
    }

    private static String servers(String now, String old) {
        try {
            JSONObject all = new JSONObject(now), was = new JSONObject(old);
            JSONArray held = all.optJSONArray("servers"), more = was.optJSONArray("servers");
            if (more == null) return now;
            if (held == null) all.put("servers", held = new JSONArray());
            Set<String> addresses = new HashSet<>();
            for (int i = 0; i < held.length(); i++) addresses.add(held.getJSONObject(i).optString("url"));
            for (int i = 0; i < more.length(); i++) {
                if (!addresses.contains(more.getJSONObject(i).optString("url"))) held.put(more.getJSONObject(i));
            }
            if (all.isNull("activeId")) all.put("activeId", was.opt("activeId"));
            return all.toString();
        } catch (JSONException e) {
            return now;
        }
    }

    private static final class Reader {

        private final Handler main = new Handler(Looper.getMainLooper());
        private final File store;
        private final File taken;
        private final Runnable done;
        private final Runnable late = () -> end(null);
        private WebView page;

        Reader(WebView page, File store, File taken, Runnable done) {
            this.page = page;
            this.store = store;
            this.taken = taken;
            this.done = done;
            WebSettings settings = page.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            settings.setAllowFileAccess(false);
            // Nothing but the words above is ever in it, so nothing else can reach `app`.
            settings.setBlockNetworkLoads(true);
            page.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    return true;
                }
            });
            page.addJavascriptInterface(this, "app");
            page.loadDataWithBaseURL(ORIGIN, READ, "text/html", "utf-8", null);
            // The app is not kept waiting for an engine that says nothing.
            main.postDelayed(late, 5000);
        }

        @JavascriptInterface
        public void kept(String json) {
            main.post(() -> end(json));
        }

        private void end(String json) {
            if (page == null) return;
            main.removeCallbacks(late);
            page.destroy();
            page = null;
            if (json == null) Log.w("Daedalus", "what the old app kept was not read in time");
            else if (write(json)) mark(taken);
            done.run();
        }

        /** Whole or not at all. */
        private boolean write(String json) {
            File half = new File(store.getPath() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(half)) {
                // Not this package's `Files`.
                String now = store.exists() ? new String(java.nio.file.Files.readAllBytes(store.toPath()), StandardCharsets.UTF_8) : "{}";
                out.write(merge(now, json).getBytes(StandardCharsets.UTF_8));
                out.getFD().sync();
            } catch (IOException | JSONException e) {
                Log.w("Daedalus", "what the old app kept was not written", e);
                return false;
            }
            if (half.renameTo(store)) return true;
            Log.w("Daedalus", "what the old app kept was not written");
            return false;
        }
    }
}
