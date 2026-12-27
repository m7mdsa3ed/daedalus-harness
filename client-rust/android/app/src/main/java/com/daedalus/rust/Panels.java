package com.daedalus.rust;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * What Android lays over the app (`droid/panels.rs`): a WebView for each, which is shown nothing but what this class
 * hands it. It outlives an activity, and the next one is given its views again.
 */
final class Panels {

    /** All of it is the main thread's. */
    private static final Map<Integer, Panel> OPEN = new HashMap<>();
    private static Activity on;
    /** Something of the app lies over the page, which these views would otherwise be drawn over. */
    private static boolean covered;

    private Panels() {}

    /** Called for each activity, before anything of it is used. */
    static void attach(Activity activity) {
        on = activity;
        for (Panel one : OPEN.values()) {
            one.drop();
            one.make(activity);
        }
        Bridge.listen(new Bridge.Listener() {
            @Override
            public void onDestroy(Activity gone) {
                if (gone != on) return;
                for (Panel one : OPEN.values()) one.drop();
                on = null;
            }
        });
        Screen.attach(activity);
    }

    /** "id\nkind\nmime\npath" */
    static String open(Activity activity, String said, byte[] bytes) {
        String[] part = said.split("\n", 4);
        activity.runOnUiThread(() -> {
            Panel made = new Panel(part[1], part[2], new File(part[3]));
            OPEN.put(Integer.parseInt(part[0]), made);
            if (on != null) made.make(on);
        });
        return null;
    }

    /** "id,x,y,width,height,shown", in the app's own pixels. */
    static String place(Activity activity, String said, byte[] bytes) {
        String[] part = said.split(",");
        activity.runOnUiThread(() -> {
            Panel one = OPEN.get(Integer.parseInt(part[0]));
            if (one == null) return;
            for (int i = 0; i < 4; i++) one.at[i] = Float.parseFloat(part[i + 1]);
            one.shown = Boolean.parseBoolean(part[5]);
            one.place();
        });
        return null;
    }

    /** "1" while the page is covered. */
    static String cover(Activity activity, String said, byte[] bytes) {
        activity.runOnUiThread(() -> {
            covered = said.equals("1");
            for (Panel one : OPEN.values()) one.place();
        });
        return null;
    }

    static String lift(Activity activity, String id, byte[] bytes) {
        activity.runOnUiThread(() -> {
            Panel one = OPEN.get(Integer.parseInt(id));
            if (one == null) return;
            one.lifted = true;
            one.place();
        });
        return null;
    }

    /** "id\nscript" */
    static String run(Activity activity, String said, byte[] bytes) {
        String[] part = said.split("\n", 2);
        activity.runOnUiThread(() -> {
            Panel one = OPEN.get(Integer.parseInt(part[0]));
            if (one != null) one.run(part[1]);
        });
        return null;
    }

    static String close(Activity activity, String id, byte[] bytes) {
        activity.runOnUiThread(() -> {
            Panel one = OPEN.remove(Integer.parseInt(id));
            if (one == null) return;
            one.end();
            one.drop();
        });
        return null;
    }

    private static final class Panel extends WebViewClient {

        private final String kind;
        private final String mime;
        private final File file;
        /** No address of anybody's, so a request for it never leaves the phone. */
        private final String host;
        private final String origin;
        final float[] at = new float[4];
        boolean shown;
        /** It is above the page, in a sheet or a dialog. */
        boolean lifted;
        private WebView view;
        private boolean loaded;
        private final List<String> waiting = new ArrayList<>();
        private PdfRenderer pdf;
        private boolean ended;

        Panel(String kind, String mime, File file) {
            this.kind = kind;
            this.mime = mime;
            this.file = file;
            boolean recorder = kind.equals("recorder");
            // Its film is watched in a dialog.
            lifted = recorder;
            host = recorder ? "recorder.invalid" : "preview.invalid";
            // A page that is being looked at may ask for what is on plain http, as it could from the wrapper.
            origin = (recorder ? "https://" : "http://") + host;
        }

        void make(Activity activity) {
            try {
                view = new WebView(activity);
            } catch (RuntimeException e) {
                // Android has none while it is being updated.
                Log.w("Daedalus", "there is no WebView", e);
                return;
            }
            WebSettings settings = view.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setMediaPlaybackRequiresUserGesture(false);
            if (kind.equals("pdf")) {
                settings.setBuiltInZoomControls(true);
                settings.setDisplayZoomControls(false);
            }
            if (!kind.equals("html")) {
                view.setBackgroundColor(Color.TRANSPARENT);
                // Only a page has fields to type in; the rest must not take the keys from the app.
                view.setFocusable(false);
                view.setFocusableInTouchMode(false);
            }
            view.setWebViewClient(this);
            if (kind.equals("recorder")) view.addJavascriptInterface(new Recorder(activity.getApplicationContext()), "app");
            ((ViewGroup) activity.findViewById(android.R.id.content)).addView(view, new FrameLayout.LayoutParams(0, 0));
            place();
            view.loadUrl(origin + "/");
        }

        void place() {
            if (view == null) return;
            float density = view.getResources().getDisplayMetrics().density;
            ViewGroup.LayoutParams size = view.getLayoutParams();
            size.width = Math.round(at[2] * density);
            size.height = Math.round(at[3] * density);
            view.setLayoutParams(size);
            view.setTranslationX(Math.round(at[0] * density));
            view.setTranslationY(Math.round(at[1] * density));
            view.setVisibility(shown && (lifted || !covered) ? View.VISIBLE : View.INVISIBLE);
        }

        void run(String script) {
            if (loaded) view.evaluateJavascript(script, null);
            else waiting.add(script);
        }

        /** Its view goes. */
        void drop() {
            loaded = false;
            if (view == null) return;
            // The recorder's films and the answers it owed went with the page, and whoever waits is told.
            if (kind.equals("recorder") && !ended) Bridge.send("page", "!", null);
            ((ViewGroup) view.getParent()).removeView(view);
            view.destroy();
            view = null;
        }

        /** It goes for good. */
        synchronized void end() {
            ended = true;
            if (pdf != null) pdf.close();
            pdf = null;
        }

        @Override
        public void onPageFinished(WebView page, String url) {
            if (page != view) return;
            loaded = true;
            for (String script : waiting) view.evaluateJavascript(script, null);
            waiting.clear();
        }

        /** A link leaves for the browser, and what is shown stays what it is. */
        @Override
        public boolean shouldOverrideUrlLoading(WebView page, WebResourceRequest request) {
            // A frame inside a page may go where it likes by itself, still shut in.
            if (!request.isForMainFrame() && !request.hasGesture()) return false;
            Uri url = request.getUrl();
            boolean web = "http".equals(url.getScheme()) || "https".equals(url.getScheme());
            if (request.hasGesture() && web && !host.equals(url.getHost())) {
                try {
                    page.getContext().startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (ActivityNotFoundException e) {
                    Log.w("Daedalus", "nothing opens " + url, e);
                }
            }
            return true;
        }

        /** Without this a page that runs out of memory takes the app with it. */
        @Override
        public boolean onRenderProcessGone(WebView page, RenderProcessGoneDetail detail) {
            if (page != view) return true;
            drop();
            // The recorder's scripts would only queue without a page. Another view is left empty: it may crash again.
            if (kind.equals("recorder")) new Handler(Looper.getMainLooper()).post(() -> {
                if (view == null && !ended && on != null) make(on);
            });
            return true;
        }

        /** Not on the main thread. */
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView page, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (!host.equals(url.getHost())) return null;
            String path = url.getPath();
            String name = url.getLastPathSegment();
            String range = request.getRequestHeaders().get("Range");
            boolean recorder = kind.equals("recorder");
            try {
                if ("/".equals(path)) {
                    return new WebResourceResponse("text/html", "utf-8", recorder ? new FileInputStream(file) : new ByteArrayInputStream(page().getBytes(StandardCharsets.UTF_8)));
                }
                if (!recorder && "/file".equals(path)) {
                    String type = kind.equals("html") ? "text/html" : mime.isEmpty() ? "application/octet-stream" : mime;
                    return serve(file, type, range);
                }
                if (recorder && path.startsWith("/film/") && !name.contains("/")) {
                    return serve(new File(Screen.folder(page.getContext()), name), name.endsWith(".webm") ? "video/webm" : "video/mp4", range);
                }
                if (kind.equals("pdf") && path.startsWith("/page/")) {
                    return new WebResourceResponse("image/jpeg", null, new ByteArrayInputStream(picture(Integer.parseInt(name))));
                }
            } catch (IOException | RuntimeException e) {
                Log.w("Daedalus", "not shown: " + path, e);
            }
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
        }

        /** The page around what is shown. */
        private String page() {
            String head = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
                + "<style>html,body{margin:0;height:100%}";
            String middle = "body{overflow:hidden;display:flex;align-items:center;justify-content:center}";
            switch (kind) {
                case "html":
                    // Scripts yes, the app's origin no.
                    return head + "body{overflow:hidden}iframe{display:block;border:0;width:100%;height:100%;background:white}</style>"
                        + "<iframe sandbox='allow-scripts allow-forms allow-popups' referrerpolicy=no-referrer src=/file></iframe>";
                case "video":
                    return head + middle + "video{width:100%;height:100%;background:black}</style><video controls playsinline src=/file></video>";
                case "audio":
                    return head + middle + "audio{width:100%}</style><audio controls src=/file></audio>";
                case "image":
                    return head + middle + "img{width:100%;height:100%;object-fit:scale-down}</style><img src=/file>";
                default:
                    return head + "img{display:block;width:100%;height:auto;margin-bottom:8px;background:white}p{font:14px sans-serif;color:gray;text-align:center}</style>" + pages();
            }
        }

        // A WebView draws no PDF, so its pages are drawn here and shown as pictures.

        private PdfRenderer renderer() throws IOException {
            if (ended) throw new IOException("closed");
            if (pdf == null) pdf = new PdfRenderer(ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY));
            return pdf;
        }

        private synchronized String pages() {
            try {
                StringBuilder all = new StringBuilder();
                for (int n = 0; n < renderer().getPageCount(); n++) {
                    try (PdfRenderer.Page one = renderer().openPage(n)) {
                        all.append("<img loading=lazy width=").append(one.getWidth()).append(" height=").append(one.getHeight()).append(" src=/page/").append(n).append('>');
                    }
                }
                return all.toString();
            } catch (IOException | RuntimeException e) {
                Log.w("Daedalus", "the PDF did not open", e);
                return "<p>This PDF could not be opened.</p>";
            }
        }

        private synchronized byte[] picture(int n) throws IOException {
            try (PdfRenderer.Page one = renderer().openPage(n)) {
                // Sharp enough to be pinched into, and a very long page is not drawn past what memory holds.
                float scale = Math.min(1600f / one.getWidth(), 6000f / one.getHeight());
                Bitmap paper = Bitmap.createBitmap(Math.max(1, Math.round(one.getWidth() * scale)), Math.max(1, Math.round(one.getHeight() * scale)), Bitmap.Config.ARGB_8888);
                paper.eraseColor(Color.WHITE);
                one.render(paper, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                ByteArrayOutputStream made = new ByteArrayOutputStream();
                paper.compress(Bitmap.CompressFormat.JPEG, 90, made);
                paper.recycle();
                return made.toByteArray();
            }
        }
    }

    /** A film is asked for in parts, as it is moved through. */
    private static WebResourceResponse serve(File file, String type, String range) throws IOException {
        long whole = file.length();
        Map<String, String> headers = new HashMap<>();
        headers.put("Accept-Ranges", "bytes");
        InputStream body = new FileInputStream(file);
        if (range == null) return new WebResourceResponse(type, "utf-8", 200, "OK", headers, body);
        String[] ends = range.substring(range.indexOf('=') + 1).split("-", 2);
        long from = ends[0].isEmpty() ? whole - Long.parseLong(ends[1]) : Long.parseLong(ends[0]);
        long to = ends[0].isEmpty() || ends[1].isEmpty() ? whole - 1 : Long.parseLong(ends[1]);
        headers.put("Content-Range", "bytes " + from + "-" + to + "/" + whole);
        // The WebView skips to where the part starts by itself, so it is handed the whole stream.
        return new WebResourceResponse(type, "utf-8", 206, "Partial Content", headers, body);
    }

    /** What the recorder's page, and no other, may say: its answers, and a film it made again. */
    private static final class Recorder {

        private final Context context;

        Recorder(Context context) {
            this.context = context;
        }

        @JavascriptInterface
        public void said(String text) {
            Bridge.send("page", text, null);
        }

        @JavascriptInterface
        public boolean piece(String name, String data) {
            if (!name.matches("edit-[0-9]+\\.(mp4|webm)")) return false;
            try (FileOutputStream film = new FileOutputStream(new File(Screen.folder(context), name), true)) {
                film.write(Base64.decode(data, Base64.DEFAULT));
                return true;
            } catch (IOException | IllegalArgumentException e) {
                Log.w("Daedalus", "the recording was not saved", e);
                return false;
            }
        }
    }
}
