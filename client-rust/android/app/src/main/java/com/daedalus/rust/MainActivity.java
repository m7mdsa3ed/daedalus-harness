package com.daedalus.rust;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.Choreographer;
import android.view.Display;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsAnimationCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.ServerPath;
import com.getcapacitor.WebViewListener;
import java.io.File;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.json.JSONObject;

/** The web build in a WebView, which draws a page as often as the screen does. Chrome stops at 60. */
public class MainActivity extends BridgeActivity {

    /** The page has been drawn, and the splash may go. */
    private boolean drawn;

    private Updates updates;

    /** Where the tap on a notification leads, until the page has asked. */
    private String opened;

    private static final int KEYBOARD = WindowInsetsCompat.Type.ime();

    /** Before this the window is not laid out under its bars, and Capacitor makes room for the keyboard. */
    private static final boolean FOLLOWS_KEYBOARD = Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM;

    /** How many of the keyboard's movements are under way: one may begin before the last is over. */
    private int keyboardMoves;
    private float keyboardHeight;
    private boolean keyboardClosed = true;

    /** What the page wants recorded, while Android asks the reader. */
    private int filmBits;
    private boolean filmSound;
    private long filmMost;
    private boolean filmAsked;

    private final ActivityResultLauncher<Intent> askScreen = registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), answer -> {
        filmAsked = false;
        if (answer.getResultCode() != Activity.RESULT_OK || answer.getData() == null) {
            tellFilm("refused", null, false);
            return;
        }
        Screen.clear(this);
        Screen.start(this, answer.getData(), filmBits, filmSound, filmMost, new Screen.Heard() {
            @Override
            public void began() {
                tellFilm("began", null, false);
            }

            @Override
            public void ended(File film, boolean full) {
                tellFilm("ended", film == null ? null : Bridge.CAPACITOR_FILE_START + film.getPath(), full);
            }

            @Override
            public void failed(String why) {
                tellFilm("failed", why, false);
            }
        });
    });

    private final ActivityResultLauncher<String> askMicrophone = registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
        if (granted) {
            askForScreen();
            return;
        }
        filmAsked = false;
        tellFilm("failed", "Microphone access was refused. Turn it off under Recording settings, or allow it in Android's settings.", false);
    });

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen splash = SplashScreen.installSplashScreen(this);
        long began = SystemClock.uptimeMillis();
        // A page that never comes has something to say about it, and must not be behind this for good.
        splash.setKeepOnScreenCondition(() -> !drawn && SystemClock.uptimeMillis() - began < 4000);
        bridgeBuilder.addWebViewListener(new WebViewListener() {
            @Override
            public void onPageLoaded(WebView page) {
                page.postVisualStateCallback(0, new WebView.VisualStateCallback() {
                    @Override
                    public void onComplete(long id) {
                        drawn = true;
                        Log.i("Daedalus", "page drawn after " + (SystemClock.uptimeMillis() - began) + " ms");
                    }
                });
            }
        });
        updates = new Updates(this, new Updates.Host() {
            @Override
            public void open(File folder) {
                if (folder == null) getBridge().setServerAssetPath(Bridge.DEFAULT_WEB_ASSET_DIR);
                else getBridge().setServerBasePath(folder.getPath());
            }

            @Override
            public void tell(String state) {
                // Before there is a page there is nobody to tell, and it asks for itself.
                if (getBridge() == null) return;
                getBridge().getWebView().evaluateJavascript("globalThis.daedalusUpdate?.(" + JSONObject.quote(state) + ")", null);
            }
        });
        File newer = updates.folder();
        if (newer != null) bridgeBuilder.setServerPath(new ServerPath(ServerPath.PathType.BASE_PATH, newer.getPath()));
        super.onCreate(savedInstanceState);
        getBridge().getWebView().addJavascriptInterface(new Phone(), "DaedalusPhone");
        if (FOLLOWS_KEYBOARD) followKeyboard();
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                // The page says `leave` when it has nothing to go back from. One that is not up yet says nothing.
                getBridge().getWebView().evaluateJavascript("globalThis.daedalusBack?.() ?? false", heard -> {
                    if (!"true".equals(heard)) moveTaskToBack(true);
                });
            }
        });
    }

    /**
     * The page is told where the keyboard is on every frame of its way, and makes room for it itself.
     * Nothing under this view hears of a keyboard: Capacitor would give the page its last size at once.
     */
    private void followKeyboard() {
        View content = findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
            // Said with the place it is going to before it moves, so only one that does not move is taken from here.
            if (keyboardMoves == 0) tellKeyboard(insets, true);
            return new WindowInsetsCompat.Builder(insets).setInsets(KEYBOARD, Insets.NONE).setVisible(KEYBOARD, false).build();
        });
        ViewCompat.setWindowInsetsAnimationCallback(content, new WindowInsetsAnimationCompat.Callback(WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_STOP) {
            @Override
            public void onPrepare(WindowInsetsAnimationCompat animation) {
                if ((animation.getTypeMask() & KEYBOARD) != 0) keyboardMoves++;
            }

            @Override
            public WindowInsetsCompat onProgress(WindowInsetsCompat insets, List<WindowInsetsAnimationCompat> running) {
                if (keyboardMoves > 0) tellKeyboard(insets, false);
                return insets;
            }

            @Override
            public void onEnd(WindowInsetsAnimationCompat animation) {
                if ((animation.getTypeMask() & KEYBOARD) == 0) return;
                keyboardMoves = Math.max(0, keyboardMoves - 1);
                WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(content);
                if (keyboardMoves == 0 && insets != null) tellKeyboard(insets, true);
            }
        });
    }

    /** How much of the page the keyboard covers, in the page's own pixels, and whether it has gone. */
    private void tellKeyboard(WindowInsetsCompat insets, boolean still) {
        WebView page = getBridge().getWebView();
        // An older WebView is kept off the bars, and what is under it is not the page's.
        int below = ((View) page.getParent()).getPaddingBottom();
        float height = Math.max(0, insets.getInsets(KEYBOARD).bottom - below) / getResources().getDisplayMetrics().density;
        // A keyboard that floats covers nothing and is still there.
        boolean closed = still ? !insets.isVisible(KEYBOARD) : keyboardClosed && height == 0;
        if (height == keyboardHeight && closed == keyboardClosed) return;
        keyboardHeight = height;
        keyboardClosed = closed;
        page.evaluateJavascript(String.format(Locale.ROOT, "globalThis.daedalusKeyboard?.(%.2f,%b)", height, closed), null);
    }

    private void film(int bits, boolean sound, long most) {
        if (filmAsked || Screen.busy()) {
            tellFilm("failed", "The screen is being recorded already.", false);
            return;
        }
        filmAsked = true;
        filmBits = bits;
        filmSound = sound;
        filmMost = most;
        if (sound && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) askMicrophone.launch(Manifest.permission.RECORD_AUDIO);
        else askForScreen();
    }

    private void askForScreen() {
        askScreen.launch(getSystemService(MediaProjectionManager.class).createScreenCaptureIntent());
    }

    /** How the recording the page asked for stands. `said` is where its film is, or what went wrong. */
    private void tellFilm(String what, String said, boolean full) {
        if (isDestroyed() || getBridge() == null) return;
        getBridge().getWebView().evaluateJavascript("globalThis.daedalusCapture?.(" + JSONObject.quote(what) + "," + (said == null ? "null" : JSONObject.quote(said)) + "," + full + ")", null);
    }

    /** Also called with the intent the app was started with. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (Screen.STOP.equals(intent.getAction())) {
            Screen.halt();
            return;
        }
        String path = intent.getStringExtra(Notices.PATH);
        // Brought back from the list of recent apps, it comes with the tap of the last time.
        if (path == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        synchronized (this) {
            opened = path;
        }
        tellNews();
    }

    private synchronized String takeOpened() {
        String path = opened;
        opened = null;
        return path;
    }

    /** A notification was tapped, or the reader may have changed whether there are any. The page asks which. */
    private void tellNews() {
        getBridge().getWebView().evaluateJavascript("globalThis.daedalusNews?.()", null);
    }

    @Override
    public void onResume() {
        super.onResume();
        askForTheFastestScreen();
        updates.resume();
        tellNews();
    }

    @Override
    public void onPause() {
        super.onPause();
        updates.pause();
    }

    @Override
    public void onDestroy() {
        // Its page is gone, and with it whoever would watch it.
        Screen.halt();
        updates.close();
        super.onDestroy();
    }

    /** A phone keeps an app at 60 until it asks, and a WebView does not ask for its page. */
    private void askForTheFastestScreen() {
        Display display = getWindowManager().getDefaultDisplay();
        Display.Mode now = display.getMode();
        Display.Mode best = now;
        for (Display.Mode mode : display.getSupportedModes()) {
            boolean same = mode.getPhysicalWidth() == now.getPhysicalWidth() && mode.getPhysicalHeight() == now.getPhysicalHeight();
            if (same && mode.getRefreshRate() > best.getRefreshRate()) best = mode;
        }
        WindowManager.LayoutParams params = getWindow().getAttributes();
        params.preferredDisplayModeId = best.getModeId();
        params.preferredRefreshRate = best.getRefreshRate();
        getWindow().setAttributes(params);
        if (Build.VERSION.SDK_INT >= 35) {
            // From here on a phone gives each window the rate its views ask for, and saves on the rest.
            getWindow().setFrameRatePowerSavingsBalanced(false);
            getBridge().getWebView().setRequestedFrameRate(best.getRefreshRate());
        }
        Log.i("Daedalus", "screen at " + now.getRefreshRate() + " Hz, asked for " + best.getRefreshRate());
    }

    /**
     * What the page cannot see or do itself: how often Android lets this app draw and what the screen is set to,
     * the keyboard, updates and notifications. It counts frames only while somebody keeps asking.
     */
    private class Phone implements Choreographer.FrameCallback {

        private volatile long asked;
        private volatile float rate;
        private volatile float screen;
        private boolean running;
        private long since;
        private int frames;

        @JavascriptInterface
        public boolean followsKeyboard() {
            return FOLLOWS_KEYBOARD;
        }

        @JavascriptInterface
        public void leave() {
            runOnUiThread(() -> moveTaskToBack(true));
        }

        @JavascriptInterface
        public String update() {
            return updates.state();
        }

        @JavascriptInterface
        public void lookForUpdate() {
            runOnUiThread(() -> updates.look(true));
        }

        @JavascriptInterface
        public void takeUpdate() {
            runOnUiThread(() -> updates.take());
        }

        @JavascriptInterface
        public void started() {
            runOnUiThread(() -> updates.started());
        }

        @JavascriptInterface
        public void failed(String why) {
            runOnUiThread(() -> updates.failed(why));
        }

        @JavascriptInterface
        public String notices() {
            return Notices.state(MainActivity.this);
        }

        @JavascriptInterface
        public void askNotices() {
            runOnUiThread(() -> Notices.ask(MainActivity.this));
        }

        @JavascriptInterface
        public boolean fillsScreen() {
            return Notices.fills(MainActivity.this);
        }

        @JavascriptInterface
        public void askFillsScreen() {
            runOnUiThread(() -> Notices.askFills(MainActivity.this));
        }

        @JavascriptInterface
        public boolean coversScreen() {
            return Notices.covers(MainActivity.this);
        }

        @JavascriptInterface
        public void askCoversScreen() {
            runOnUiThread(() -> Notices.askCovers(MainActivity.this));
        }

        @JavascriptInterface
        public void wantNotices(String kinds) {
            Notices.want(MainActivity.this, kinds);
        }

        @JavascriptInterface
        public void tryNotice(String title, String body) {
            Notices.show(MainActivity.this, Notice.read(Map.of("title", title, "body", body, "event", "turnFinished"), "done"));
        }

        /** Answered through `daedalusCapture`: that it began or was refused, and then how it ended. */
        @JavascriptInterface
        public void capture(int bits, boolean sound, double most) {
            runOnUiThread(() -> film(bits, sound, (long) most));
        }

        @JavascriptInterface
        public void haltCapture() {
            runOnUiThread(Screen::halt);
        }

        @JavascriptInterface
        public double captureSize() {
            return Screen.size();
        }

        /** This wrapper draws the live card (Notices.bar), so a server may send it. */
        @JavascriptInterface
        public boolean live() {
            return true;
        }

        @JavascriptInterface
        public String opened() {
            return takeOpened();
        }

        /** What the reader said to a request on the full screen (Urgent.java), once. */
        @JavascriptInterface
        public String answer() {
            return Notices.takeAnswer();
        }

        /** Answered through `daedalusToken`, with the id it was asked under. */
        @JavascriptInterface
        public void pushToken(String id, String config) {
            Notices.token(getApplicationContext(), config, (token, why) -> runOnUiThread(() -> {
                if (isDestroyed()) return;
                String said = JSONObject.quote(id) + "," + (token == null ? "null" : JSONObject.quote(token)) + "," + (why == null ? "null" : JSONObject.quote(why));
                getBridge().getWebView().evaluateJavascript("globalThis.daedalusToken?.(" + said + ")", null);
            }));
        }

        @JavascriptInterface
        public String rates() {
            asked = System.nanoTime();
            runOnUiThread(() -> {
                screen = getWindowManager().getDefaultDisplay().getMode().getRefreshRate();
                if (running) return;
                running = true;
                since = 0;
                Choreographer.getInstance().postFrameCallback(this);
            });
            return String.format(Locale.ROOT, "%.0f,%.0f", rate, screen);
        }

        @Override
        public void doFrame(long time) {
            if (since == 0) {
                since = time;
                frames = 0;
            } else if (++frames > 1 && time - since >= 500_000_000L) {
                rate = frames * 1e9f / (time - since);
                since = time;
                frames = 0;
            }
            running = System.nanoTime() - asked < 2_000_000_000L;
            if (running) Choreographer.getInstance().postFrameCallback(this);
        }
    }
}
