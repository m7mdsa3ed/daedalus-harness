package com.daedalus.rust;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Point;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import android.view.Display;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.io.File;
import java.io.IOException;

/**
 * Records the screen to a file (`recorder/droid.rs`). It is a service because the reader leaves the app to show
 * another one, and Android lets nothing else go on then. What happens to a recording is said as `film`:
 * "what,full,rest", where after `began` comes one of `ended` and `failed`, once.
 */
public final class Screen extends Service {

    /** On the intent of the notification's key: it brings the app back, where the recording is watched. */
    static final String STOP = "com.daedalus.rust.STOP_RECORDING";

    private static final String CHANNEL = "recording.v1";
    private static final int NOTICE = 2979;
    private static final int CONSENT = 400;
    private static final int MICROPHONE = 401;

    /** One was asked for, and its end has not been said. */
    private static volatile boolean busy;
    private static int bits;
    private static boolean sound;
    private static long most;
    private static Screen running;

    private File film;
    private MediaProjection projection;
    private VirtualDisplay display;
    private MediaRecorder recorder;
    private boolean recording;
    private boolean full;
    private boolean over;

    private final MediaProjection.Callback revoked = new MediaProjection.Callback() {
        @Override
        public void onStop() {
            finish(null);
        }
    };

    /** Called for each activity, which is who Android answers. */
    static void attach(Activity activity) {
        Bridge.listen(new Bridge.Listener() {
            @Override
            public void onNewIntent(Activity on, Intent intent) {
                if (STOP.equals(intent.getAction())) halt();
            }

            @Override
            public void onRequestPermissionsResult(Activity on, int request, String[] permissions, int[] results) {
                if (request != MICROPHONE) return;
                if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) consent(on);
                else refuse("failed", "Microphone access was refused. Turn it off under Recording settings, or allow it in Android's settings.");
            }

            @Override
            public void onActivityResult(Activity on, int request, int result, Intent data) {
                if (request != CONSENT) return;
                if (result != Activity.RESULT_OK || data == null) {
                    refuse("refused", "");
                    return;
                }
                clear(on);
                try {
                    ContextCompat.startForegroundService(on, new Intent(on, Screen.class).putExtra(Intent.EXTRA_INTENT, data));
                } catch (RuntimeException e) {
                    Log.w("Daedalus", "the recorder did not start", e);
                    refuse("failed", "Android did not let the recording start.");
                }
            }

            /** An activity that Android only takes back leaves the recording on: the app is still there. */
            @Override
            public void onDestroy(Activity on) {
                if (!on.isFinishing()) return;
                if (running != null) halt();
                else if (busy) refuse("refused", "");
            }
        });
    }

    /** "bits,sound,most". What it returns is why not. */
    static String record(Activity activity, String said, byte[] bytes) {
        if (busy) return "The screen is being recorded already.";
        busy = true;
        String[] part = said.split(",");
        activity.runOnUiThread(() -> {
            bits = Integer.parseInt(part[0]);
            sound = Boolean.parseBoolean(part[1]);
            most = Long.parseLong(part[2]);
            if (sound && ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                activity.requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, MICROPHONE);
            } else {
                consent(activity);
            }
        });
        return null;
    }

    static String end(Activity activity, String said, byte[] bytes) {
        activity.runOnUiThread(Screen::halt);
        return null;
    }

    private static void consent(Activity activity) {
        try {
            activity.startActivityForResult(activity.getSystemService(MediaProjectionManager.class).createScreenCaptureIntent(), CONSENT);
        } catch (ActivityNotFoundException e) {
            Log.w("Daedalus", "Android does not ask about the screen", e);
            refuse("failed", "Android did not let the recording start.");
        }
    }

    /** It ends before there was anything. */
    private static void refuse(String what, String why) {
        busy = false;
        tell(what, false, why);
    }

    private static void tell(String what, boolean full, String rest) {
        Bridge.send("film", what + "," + full + "," + rest, null);
    }

    static void halt() {
        if (running != null) running.finish(null);
    }

    /** Films stay only until the next one. */
    private static void clear(Context context) {
        File[] old = folder(context).listFiles();
        if (old == null) return;
        for (File file : old) {
            if (!file.delete()) Log.w("Daedalus", "an old recording stays: " + file);
        }
    }

    static File folder(Context context) {
        return new File(context.getCacheDir(), "recordings");
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    @SuppressWarnings("deprecation")
    public int onStartCommand(Intent intent, int flags, int id) {
        if (running != null) return START_NOT_STICKY;
        running = this;
        try {
            int kind = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
            if (sound && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) kind |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            // Before anything else: Android ends an app whose service does not say this at once.
            ServiceCompat.startForeground(this, NOTICE, notice(), kind);
            if (!busy) throw new IllegalStateException("nobody asked");
            record(intent.getParcelableExtra(Intent.EXTRA_INTENT));
            recording = true;
            tell("began", false, film.getPath());
        } catch (IOException | RuntimeException e) {
            Log.w("Daedalus", "the screen was not recorded", e);
            finish("Android could not record the screen.");
        }
        return START_NOT_STICKY;
    }

    private void record(Intent consent) throws IOException {
        Handler main = new Handler(Looper.getMainLooper());
        projection = getSystemService(MediaProjectionManager.class).getMediaProjection(Activity.RESULT_OK, consent);
        if (projection == null) throw new IllegalStateException("no projection");
        projection.registerCallback(revoked, main);

        File folder = folder(this);
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("no folder for it");
        File made = new File(folder, "screen-" + System.currentTimeMillis() + ".mp4");
        Point size = size(this, bits);
        recorder = made();
        if (sound) recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
        recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE);
        recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
        recorder.setOutputFile(made.getPath());
        recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264);
        recorder.setVideoSize(size.x, size.y);
        recorder.setVideoFrameRate(30);
        recorder.setVideoEncodingBitRate(bits);
        if (sound) {
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            recorder.setAudioSamplingRate(44_100);
            recorder.setAudioEncodingBitRate(96_000);
        }
        recorder.setMaxFileSize(most);
        recorder.setOnInfoListener((from, what, extra) -> {
            if (what != MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) return;
            full = true;
            finish(null);
        });
        recorder.setOnErrorListener((from, what, extra) -> finish("Android's recorder stopped (" + what + ")."));
        film = made;
        recorder.prepare();
        // Another shape than the screen's, as when the phone is turned, is drawn with bars.
        display = projection.createVirtualDisplay("Daedalus", size.x, size.y, getResources().getConfiguration().densityDpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, recorder.getSurface(), null, main);
        recorder.start();
    }

    @SuppressWarnings("deprecation")
    private MediaRecorder made() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? new MediaRecorder(this) : new MediaRecorder();
    }

    @SuppressWarnings("deprecation")
    private static Point size(Context context, int bits) {
        Point whole = new Point();
        context.getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY).getRealSize(whole);
        int[] fits = fits(whole.x, whole.y, bits >= 4_000_000 ? 1920 : 1280);
        return new Point(fits[0], fits[1]);
    }

    /** The screen's shape no longer than `most`, in the even numbers an encoder takes. */
    static int[] fits(int width, int height, int most) {
        double part = Math.min(1, (double) most / Math.max(width, height));
        return new int[] { Math.max(2, (int) Math.round(width * part / 2) * 2), Math.max(2, (int) Math.round(height * part / 2) * 2) };
    }

    /** End it, however it came to that. `why` is what went wrong, if anything did. */
    private void finish(String why) {
        if (over) return;
        over = true;
        boolean kept = recording;
        if (recorder != null) {
            try {
                if (recording) recorder.stop();
            } catch (RuntimeException e) {
                // It says so when not one frame came. One that was full has stopped by itself.
                kept = full;
            }
            recorder.release();
        }
        if (display != null) display.release();
        if (projection != null) {
            projection.unregisterCallback(revoked);
            projection.stop();
        }
        File made = film;
        if (made != null && (!kept || made.length() == 0)) {
            if (!made.delete()) Log.w("Daedalus", "an empty recording stays: " + made);
            made = null;
        }
        running = null;
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
        if (!busy) return;
        busy = false;
        // What was filmed before something went wrong is still worth watching.
        if (why != null && made == null) tell("failed", false, why);
        else tell("ended", full, made == null ? "" : made.getPath());
    }

    @Override
    public void onTaskRemoved(Intent root) {
        finish(null);
    }

    @Override
    public void onDestroy() {
        finish(null);
        super.onDestroy();
    }

    private Notification notice() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel made = new NotificationChannel(CHANNEL, "Recording the screen", NotificationManager.IMPORTANCE_LOW);
            made.setShowBadge(false);
            manager.createNotificationChannel(made);
        }
        Intent stop = new Intent(this, MainActivity.class).setAction(STOP).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent press = PendingIntent.getActivity(this, NOTICE, stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.notice_mark)
            .setContentTitle(sound ? "Recording the screen and the microphone" : "Recording the screen")
            .setContentText("Tap to stop and watch it")
            .setContentIntent(press)
            .addAction(0, "Stop", press)
            .setOngoing(true)
            .setUsesChronometer(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }
}
