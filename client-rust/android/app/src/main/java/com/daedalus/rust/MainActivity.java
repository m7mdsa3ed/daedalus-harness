package com.daedalus.rust;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.Choreographer;
import android.view.Display;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityManager;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsAnimationCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.util.List;
import java.util.Locale;

/**
 * The window GPUI draws in, and what only Java hears of: touches, keys, the keyboard, the bars, the system's theme.
 * GPUI runs on a thread of the library's own (`gpui-mobile`, `host.rs`), which outlives this. The library is loaded
 * here and not by Android, so that a downloaded one can take the place of the APK's. What a feature needs of an
 * activity it asks of `Bridge`, so this file is left alone.
 */
public final class MainActivity extends Activity implements SurfaceHolder.Callback {

    private static boolean loaded;
    private static boolean started;
    /** The first frame has been drawn, and the splash may go. */
    private static boolean drawn;
    // Android may build a second activity before it has ended the first, whose surface and stop then come after the
    // new one's and must not switch off what it draws on.
    private static MainActivity newest;
    private static SurfaceHolder drawnOn;

    private static native void nativeCreate(Activity activity, String files);
    private static native void nativeStart();
    private static native void nativeSurface(Surface surface, float scale);
    private static native void nativeSurfaceGone();
    private static native void nativeActive(boolean active);
    private static native boolean nativeTouch(int action, int index, int[] ids, float[] places);
    private static native void nativeKey(int code, int action, int meta, int unicode);
    private static native void nativeMouse(int kind, float x, float y, int button, float across, float along, int meta);
    static native void nativeIme(long session, int kind, String text, int start, int end);
    private static native void nativeNight(boolean dark);
    private static native void nativeInsets(int left, int top, int right, int bottom);
    private static native void nativeA11yClients(boolean connected);

    private static final int KEYBOARD = WindowInsetsCompat.Type.ime();

    private SurfaceView surface;
    private Ime ime;

    /** How many of the keyboard's movements are under way: one may begin before the last is over. */
    private int keyboardMoves;
    private float keyboardHeight;
    private boolean keyboardClosed = true;
    /** What the focused field asks of the soft keyboard. */
    private int traits;
    /** The mark of a dead key that waits for its letter. */
    private int accent;

    /** The mouse button held: 1 the first, 2 the second, 3 the wheel. */
    private int button;
    private float hoverX, hoverY;
    private final Runnable gone = () -> nativeMouse(4, hoverX, hoverY, 0, 0, 0, 0);

    private final AccessibilityManager.AccessibilityStateChangeListener readers = enabled -> nativeA11yClients(enabled);

    @Override
    protected void onCreate(Bundle state) {
        SplashScreen splash = SplashScreen.installSplashScreen(this);
        long began = SystemClock.uptimeMillis();
        // An app that never draws must not be behind this for good.
        splash.setKeepOnScreenCondition(() -> !drawn && SystemClock.uptimeMillis() - began < 4000);
        super.onCreate(state);
        newest = this;
        load(this);
        nativeCreate(this, getFilesDir().getAbsolutePath());

        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        if (Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
        surface = new SurfaceView(this) {
            /** Heard here, as a screen reader's adapter takes the view's one hover listener for itself. */
            @Override
            protected boolean dispatchHoverEvent(MotionEvent event) {
                // Not a touchscreen's finger: one that hovers is a screen reader exploring.
                boolean pointed = (event.isFromSource(InputDevice.SOURCE_MOUSE) || event.getToolType(0) == MotionEvent.TOOL_TYPE_STYLUS) && mouse(event);
                return super.dispatchHoverEvent(event) || pointed;
            }
        };
        surface.setFocusable(true);
        surface.setFocusableInTouchMode(true);
        surface.getHolder().addCallback(this);
        surface.setOnTouchListener((view, event) -> {
            // A previewed page that was typed into has the keys until the app is touched again.
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN && getCurrentFocus() instanceof WebView) surface.requestFocus();
            // A mouse drags to mark words, where a finger's drag scrolls.
            // A trackpad's two fingers come as one that drags, and scroll like one.
            boolean swipe = Build.VERSION.SDK_INT >= 29 && event.getClassification() == MotionEvent.CLASSIFICATION_TWO_FINGER_SWIPE;
            return event.isFromSource(InputDevice.SOURCE_MOUSE) && !swipe ? mouse(event) : touch(event);
        });
        surface.setOnGenericMotionListener((view, event) -> event.getActionMasked() == MotionEvent.ACTION_SCROLL && mouse(event));
        setContentView(surface);
        surface.requestFocus();
        night(getResources().getConfiguration());
        followInsets();
        AccessibilityManager accessibility = getSystemService(AccessibilityManager.class);
        accessibility.addAccessibilityStateChangeListener(readers);

        Bridge.create(this);
        if (!started) {
            started = true;
            // Before the app reads its settings, which the one it takes the place of may still hold.
            Takeover.run(this, MainActivity::nativeStart);
        }
        if (state == null) Bridge.intent(this, getIntent());
    }

    /** Once for the process: the newest library that was brought in, else the APK's own. */
    private static void load(Context context) {
        if (loaded) return;
        String newer = Updates.library(context);
        if (newer != null) {
            try {
                System.load(newer);
                loaded = true;
            } catch (UnsatisfiedLinkError e) {
                Log.w("Daedalus", "the downloaded library did not load", e);
                Updates.unloadable(context, String.valueOf(e.getMessage()));
            }
        }
        if (!loaded) System.loadLibrary("daedalus_client");
        loaded = true;
        Bridge.loaded = true;
    }

    // What is drawn on.

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        drawnOn = holder;
        nativeSurface(holder.getSurface(), getResources().getDisplayMetrics().density);
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        drawnOn = holder;
        nativeSurface(holder.getSurface(), getResources().getDisplayMetrics().density);
        if (Build.VERSION.SDK_INT >= 30) holder.getSurface().setFrameRate(fastestMode().getRefreshRate(), Surface.FRAME_RATE_COMPATIBILITY_DEFAULT);
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        if (holder != drawnOn) return;
        drawnOn = null;
        nativeSurfaceGone();
    }

    // What the reader does.

    private boolean touch(MotionEvent event) {
        int count = event.getPointerCount();
        int[] ids = new int[count];
        float[] places = new float[count * 2];
        for (int i = 0; i < count; i++) {
            ids[i] = event.getPointerId(i);
            places[i * 2] = event.getX(i);
            places[i * 2 + 1] = event.getY(i);
        }
        return nativeTouch(event.getActionMasked(), event.getActionIndex(), ids, places);
    }

    /** A mouse, a trackpad's pointer, or a pen over the screen. */
    private boolean mouse(MotionEvent event) {
        int kind;
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                kind = 1;
                int held = event.getButtonState();
                button = (held & MotionEvent.BUTTON_SECONDARY) != 0 ? 2 : (held & MotionEvent.BUTTON_TERTIARY) != 0 ? 3 : 1;
                break;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                kind = 2;
                break;
            case MotionEvent.ACTION_MOVE:
            case MotionEvent.ACTION_HOVER_ENTER:
            case MotionEvent.ACTION_HOVER_MOVE:
                kind = 0;
                break;
            case MotionEvent.ACTION_SCROLL:
                kind = 3;
                break;
            case MotionEvent.ACTION_HOVER_EXIT:
                // Also said just before a press, which then takes this back.
                surface.postDelayed(gone, 50);
                return true;
            default:
                return false;
        }
        surface.removeCallbacks(gone);
        hoverX = event.getX();
        hoverY = event.getY();
        nativeMouse(kind, hoverX, hoverY, button, event.getAxisValue(MotionEvent.AXIS_HSCROLL), event.getAxisValue(MotionEvent.AXIS_VSCROLL), event.getMetaState());
        if (kind == 2) button = 0;
        return true;
    }

    /** A hardware keyboard's keys, and what a soft one sends as keys. Back, the volume and the like stay Android's. */
    @Override
    @SuppressWarnings("deprecation")
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.isSystem() || event.getAction() == KeyEvent.ACTION_MULTIPLE || getCurrentFocus() instanceof WebView) return super.dispatchKeyEvent(event);
        Sound.key(event);
        int meta = event.getMetaState();
        // With Ctrl or the left Alt it is a shortcut, which writes nothing and leaves a waiting accent alone.
        boolean writes = event.getAction() == KeyEvent.ACTION_DOWN && !event.isCtrlPressed() && (meta & KeyEvent.META_ALT_LEFT_ON) == 0;
        int made = writes ? typed(event) : 0;
        // On many layouts the right Alt writes (@, the euro sign). Held as a modifier it would keep that from the field.
        int alt = KeyEvent.META_ALT_ON | KeyEvent.META_ALT_RIGHT_ON;
        if (made != 0 && (meta & KeyEvent.META_ALT_RIGHT_ON) != 0 && made != event.getUnicodeChar(meta & ~alt)) meta &= ~alt;
        nativeKey(event.getKeyCode(), event.getAction(), meta, made);
        return true;
    }

    /** What the key writes on the keyboard it is on, which is not the virtual one's layout; 0 for nothing. */
    private int typed(KeyEvent event) {
        int made = event.getUnicodeChar(event.getMetaState());
        if ((made & KeyCharacterMap.COMBINING_ACCENT) != 0) {
            accent = made & KeyCharacterMap.COMBINING_ACCENT_MASK;
            return 0;
        }
        if (accent == 0 || made == 0) return made;
        int joined = KeyCharacterMap.getDeadChar(accent, made);
        accent = 0;
        return joined != 0 ? joined : made;
    }

    /** The app says `leave` when it has nothing to go back from. One that is not up yet says nothing. */
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (!Bridge.send("back", "", null)) moveTaskToBack(true);
    }

    // What Rust calls for its text fields (`gpui-mobile`, `jni.rs`).

    public void gpuiShowKeyboard(int type, long session) {
        runOnUiThread(() -> {
            if (ime == null) ime = new Ime(this);
            ime.show(type, traits, session);
        });
    }

    public void gpuiConfigureKeyboard(int asked) {
        runOnUiThread(() -> {
            traits = asked;
            if (ime != null) ime.configure(asked);
        });
    }

    /** For a keyboard that was put away while its field kept the focus. */
    public void gpuiRaiseKeyboard() {
        runOnUiThread(() -> {
            if (ime != null) ime.raise();
        });
    }

    public void gpuiHideKeyboard(long session) {
        runOnUiThread(() -> {
            if (ime == null) return;
            ime.hide(session);
            surface.requestFocus();
        });
    }

    public void gpuiResetComposition(long session) {
        runOnUiThread(() -> {
            if (ime != null) ime.restart(session);
        });
    }

    /** The view the accessibility tree hangs on (`a11y.rs`). */
    public View gpuiA11yHost() {
        return surface;
    }

    // What Android says.

    private void night(Configuration config) {
        nativeNight((config.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES);
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        night(config);
        // Another display size or density is another scale, and may come with a surface of the same size.
        if (surface.getHolder().getSurface().isValid()) nativeSurface(surface.getHolder().getSurface(), getResources().getDisplayMetrics().density);
    }

    /** The bars at once, and the keyboard on every frame of its way. */
    private void followInsets() {
        View content = findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            nativeInsets(bars.left, bars.top, bars.right, bars.bottom);
            // Said with the place it is going to before it moves, so only one that does not move is taken from here.
            if (keyboardMoves == 0) tellKeyboard(insets, true);
            return insets;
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

    /** How much of the window the keyboard covers, in the app's own pixels, and whether it has gone. */
    private void tellKeyboard(WindowInsetsCompat insets, boolean still) {
        float height = insets.getInsets(KEYBOARD).bottom / getResources().getDisplayMetrics().density;
        // A keyboard that floats covers nothing and is still there.
        boolean closed = still ? !insets.isVisible(KEYBOARD) : keyboardClosed && height == 0;
        if (height == keyboardHeight && closed == keyboardClosed) return;
        keyboardHeight = height;
        keyboardClosed = closed;
        Bridge.send("keyboard", String.format(Locale.ROOT, "%.2f,%b", height, closed), null);
    }

    // Its life.

    @Override
    protected void onStart() {
        super.onStart();
        nativeActive(true);
        Bridge.send("visible", "1", null);
    }

    @Override
    protected void onResume() {
        super.onResume();
        askForTheFastestScreen();
        Bridge.resume(this);
    }

    @Override
    protected void onPause() {
        super.onPause();
        Bridge.pause(this);
    }

    /** Not at a pause: beside another app it is paused and still looked at. */
    @Override
    protected void onStop() {
        super.onStop();
        if (this != newest) return;
        Bridge.send("visible", "0", null);
        nativeActive(false);
    }

    @Override
    protected void onDestroy() {
        getSystemService(AccessibilityManager.class).removeAccessibilityStateChangeListener(readers);
        Bridge.destroy(this);
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        Bridge.intent(this, intent);
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        Bridge.result(this, request, result, data);
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        Bridge.permissions(this, request, permissions, results);
    }

    // What the app asks for (`droid/web.rs`), from a thread of its own.

    static String leave(Activity activity, String text, byte[] bytes) {
        activity.runOnUiThread(() -> activity.moveTaskToBack(true));
        return null;
    }

    /** The colour under the bars, as three bytes. Their marks are dark on a light one. */
    @SuppressWarnings("deprecation")
    static String bars(Activity activity, String text, byte[] shade) {
        int red = shade[0] & 0xff, green = shade[1] & 0xff, blue = shade[2] & 0xff;
        boolean light = red * 299 + green * 587 + blue * 114 >= 127_500;
        activity.runOnUiThread(() -> {
            activity.getWindow().setBackgroundDrawable(new ColorDrawable(0xff000000 | red << 16 | green << 8 | blue));
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(activity.getWindow(), activity.getWindow().getDecorView());
            bars.setAppearanceLightStatusBars(light);
            bars.setAppearanceLightNavigationBars(light);
        });
        return null;
    }

    static String drawn(Activity activity, String text, byte[] bytes) {
        activity.runOnUiThread(() -> {
            drawn = true;
            Updates.drawn(activity);
        });
        return null;
    }

    private static final Rates RATES = new Rates();

    /** "app,screen": how often Android lets this app draw, and what the screen is set to. */
    @SuppressWarnings("deprecation")
    static String rates(Activity activity, String text, byte[] bytes) {
        RATES.asked = System.nanoTime();
        activity.runOnUiThread(() -> RATES.count(activity.getWindowManager().getDefaultDisplay().getMode().getRefreshRate()));
        return String.format(Locale.ROOT, "%.0f,%.0f", RATES.rate, RATES.screen);
    }

    /** Counts frames only while somebody keeps asking. */
    private static final class Rates implements Choreographer.FrameCallback {

        volatile long asked;
        volatile float rate;
        volatile float screen;
        private boolean running;
        private long since;
        private int frames;

        void count(float mode) {
            screen = mode;
            if (running) return;
            running = true;
            since = 0;
            Choreographer.getInstance().postFrameCallback(this);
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

    @SuppressWarnings("deprecation")
    private Display.Mode fastestMode() {
        Display display = getWindowManager().getDefaultDisplay();
        Display.Mode now = display.getMode();
        Display.Mode best = now;
        for (Display.Mode mode : display.getSupportedModes()) {
            boolean same = mode.getPhysicalWidth() == now.getPhysicalWidth() && mode.getPhysicalHeight() == now.getPhysicalHeight();
            if (same && mode.getRefreshRate() > best.getRefreshRate()) best = mode;
        }
        return best;
    }

    /** A phone keeps an app at 60 until it asks. */
    private void askForTheFastestScreen() {
        Display.Mode best = fastestMode();
        WindowManager.LayoutParams params = getWindow().getAttributes();
        params.preferredDisplayModeId = best.getModeId();
        params.preferredRefreshRate = best.getRefreshRate();
        getWindow().setAttributes(params);
        if (Build.VERSION.SDK_INT >= 35) {
            // From here on a phone gives each window the rate its views ask for, and saves on the rest.
            getWindow().setFrameRatePowerSavingsBalanced(false);
            surface.setRequestedFrameRate(best.getRefreshRate());
        }
        Log.i("Daedalus", "asked the screen for " + best.getRefreshRate() + " Hz");
    }
}
