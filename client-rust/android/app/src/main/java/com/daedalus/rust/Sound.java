package com.daedalus.rust;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Log;
import android.view.KeyEvent;
import java.io.File;
import java.io.IOException;

/** The microphone, sounds, the vibrator and the motion sensors (`droid/sound.rs`). */
final class Sound {

    /** The server takes 25 MB, and what is written after the limit is crossed still has to fit. */
    private static final long MOST = 25 * 1024 * 1024 - 256 * 1024;
    private static final int ASK_MICROPHONE = 300;
    /** Sixty readings a second, which is what a page gets. */
    private static final int EVERY = 16_667;

    private static MediaRecorder recorder;
    private static File note;
    /** The recording ended by itself. */
    private static volatile boolean over;
    private static int peak;
    private static long looked;

    /** When a key last went down and came up, and whether somebody waits for it to come up. */
    private static long downAt, upAt;
    private static boolean holding;

    private static volatile boolean wanted;
    private static boolean front;
    private static SensorEventListener sensing;

    private Sound() {}

    /** Called for each activity, before anything of it is used. */
    static void attach(Activity activity) {
        Bridge.listen(new Bridge.Listener() {
            @Override
            public void onResume(Activity activity) {
                front = true;
                sense(activity);
            }

            @Override
            public void onPause(Activity activity) {
                front = false;
                sense(activity);
                release(SystemClock.uptimeMillis());
            }

            @Override
            public void onRequestPermissionsResult(Activity activity, int request, String[] permissions, int[] results) {
                if (request != ASK_MICROPHONE) return;
                Bridge.send("microphone", results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED ? "1" : "0", null);
            }

            /** The microphone is not held for an app that is gone. What was said is kept. */
            @Override
            public void onDestroy(Activity activity) {
                finish();
            }
        });
    }

    // The microphone.

    static String can(Activity activity, String text, byte[] bytes) {
        return activity.getPackageManager().hasSystemFeature(PackageManager.FEATURE_MICROPHONE) ? "1" : "0";
    }

    static String granted(Activity activity, String text, byte[] bytes) {
        return activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED ? "1" : "0";
    }

    static String ask(Activity activity, String text, byte[] bytes) {
        activity.runOnUiThread(() -> activity.requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, ASK_MICROPHONE));
        return null;
    }

    /** Start a recording. Empty when it has, else what to tell the reader. */
    @SuppressWarnings("deprecation")
    static synchronized String record(Activity activity, String text, byte[] bytes) {
        drop(activity, text, bytes);
        if (!"1".equals(can(activity, text, bytes))) return "No microphone was found.";
        boolean ogg = Build.VERSION.SDK_INT >= 29;
        File into = new File(activity.getCacheDir(), ogg ? "voice-note.ogg" : "voice-note.m4a");
        MediaRecorder own = new MediaRecorder();
        try {
            own.setAudioSource(MediaRecorder.AudioSource.MIC);
            own.setOutputFormat(ogg ? MediaRecorder.OutputFormat.OGG : MediaRecorder.OutputFormat.MPEG_4);
            own.setAudioEncoder(ogg ? MediaRecorder.AudioEncoder.OPUS : MediaRecorder.AudioEncoder.AAC);
            own.setAudioSamplingRate(48_000);
            own.setAudioEncodingBitRate(32_000);
            own.setOutputFile(into.getPath());
            own.setMaxFileSize(MOST);
            own.setOnInfoListener((one, what, extra) -> {
                if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) over = true;
            });
            own.setOnErrorListener((one, what, extra) -> over = true);
            own.prepare();
            own.start();
        } catch (IOException | RuntimeException e) {
            Log.w("Daedalus", "the microphone would not start", e);
            own.release();
            into.delete();
            return "The microphone would not start.";
        }
        recorder = own;
        note = into;
        peak = 0;
        return "";
    }

    /** End the recording: where it is, or null when there is none. */
    static synchronized String stop(Activity activity, String text, byte[] bytes) {
        finish();
        File done = note;
        note = null;
        over = false;
        return done == null ? null : done.getPath();
    }

    /** End it, and forget what was said. */
    static synchronized String drop(Activity activity, String text, byte[] bytes) {
        String at = stop(activity, text, bytes);
        if (at != null) new File(at).delete();
        return null;
    }

    /** The recorder is let go of, and its file kept. */
    private static synchronized void finish() {
        if (recorder == null) return;
        try {
            recorder.stop();
        } catch (RuntimeException e) {
            // Stopped before anything was written, so the file is no recording. One that is full is.
            if (!over) {
                note.delete();
                note = null;
            }
        }
        recorder.release();
        recorder = null;
    }

    /** From 0 to 1. Speech peaks at about four times its mean, which is what the web's level multiplies the mean by. */
    static synchronized String level(Activity activity, String text, byte[] bytes) {
        if (recorder == null) return null;
        long now = SystemClock.uptimeMillis();
        // It gives the loudest since it was last asked, so a second look right after would find nothing.
        if (now - looked >= 20) {
            peak = recorder.getMaxAmplitude();
            looked = now;
        }
        return String.valueOf(Math.min(1f, peak / 32767f));
    }

    static String over(Activity activity, String text, byte[] bytes) {
        return over ? "1" : "0";
    }

    // The key that is held to talk.

    /** Each key of a hardware keyboard (`MainActivity`). */
    static synchronized void key(KeyEvent event) {
        if (event.getAction() == KeyEvent.ACTION_UP) {
            upAt = event.getEventTime();
            release(upAt);
        } else if (event.getRepeatCount() == 0) {
            downAt = event.getEventTime();
        }
    }

    /** Answered with `letgo` and how long it was down. It may have come up before this is asked. */
    static synchronized String hold(Activity activity, String text, byte[] bytes) {
        holding = true;
        if (upAt >= downAt) release(upAt);
        return null;
    }

    private static synchronized void release(long at) {
        if (!holding) return;
        holding = false;
        Bridge.send("letgo", String.valueOf(at - downAt), null);
    }

    // Tones and the vibrator.

    /** Play 16-bit mono samples at 48 kHz, once. */
    static String play(Activity activity, String text, byte[] sound) {
        AudioTrack track = new AudioTrack.Builder()
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(48_000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(sound.length)
                .build();
        track.write(sound, 0, sound.length);
        track.play();
        // 96 bytes a millisecond.
        new Handler(Looper.getMainLooper()).postDelayed(track::release, sound.length / 96 + 200);
        return null;
    }

    /** `pattern` is milliseconds on, off, on and so on, as `navigator.vibrate` takes it. */
    @SuppressWarnings("deprecation")
    static String buzz(Activity activity, String pattern, byte[] bytes) {
        // As Chrome has it: a silenced phone does not buzz.
        if (activity.getSystemService(AudioManager.class).getRingerMode() == AudioManager.RINGER_MODE_SILENT) return null;
        String[] each = pattern.split(",");
        // Android's first is a wait.
        long[] times = new long[each.length + 1];
        for (int i = 0; i < each.length; i++) times[i + 1] = Long.parseLong(each[i]);
        activity.getSystemService(Vibrator.class).vibrate(VibrationEffect.createWaveform(times, -1));
        return null;
    }

    // Motion.

    static String want(Activity activity, String yes, byte[] bytes) {
        wanted = "1".equals(yes);
        activity.runOnUiThread(() -> sense(activity));
        return null;
    }

    static String sensors(Activity activity, String text, byte[] bytes) {
        return pushes(activity.getSystemService(SensorManager.class)) == null ? "0" : "1";
    }

    private static Sensor pushes(SensorManager sensors) {
        Sensor own = sensors.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION);
        return own != null ? own : sensors.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
    }

    /** The sensors are read only while a motion is wanted and the app is in front. On the main thread. */
    private static void sense(Context context) {
        boolean should = wanted && front;
        if (should == (sensing != null)) return;
        SensorManager sensors = context.getSystemService(SensorManager.class);
        if (!should) {
            sensors.unregisterListener(sensing);
            sensing = null;
            return;
        }
        Sensor push = pushes(sensors);
        if (push == null) return;
        Sensor turn = sensors.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
        sensing = new Feel();
        sensors.registerListener(sensing, push, EVERY);
        if (turn != null) sensors.registerListener(sensing, turn, EVERY);
    }

    /** `gesture::Sample`: milliseconds, the push in m/s2 without gravity, the turn in degrees a second. */
    private static final class Feel implements SensorEventListener {

        private final float[] pull = new float[3];
        private float turn;

        @Override
        public void onSensorChanged(SensorEvent event) {
            float[] read = event.values;
            int type = event.sensor.getType();
            if (type == Sensor.TYPE_GYROSCOPE) {
                // About the phone's long side, which is y.
                turn = (float) Math.toDegrees(read[1]);
                return;
            }
            float[] push = read.clone();
            // Only with gravity in it, which is what stays the same.
            if (type == Sensor.TYPE_ACCELEROMETER) {
                for (int i = 0; i < 3; i++) {
                    pull[i] = 0.9f * pull[i] + 0.1f * read[i];
                    push[i] = read[i] - pull[i];
                }
            }
            Bridge.send("motion", event.timestamp / 1_000_000 + "," + push[0] + "," + push[1] + "," + push[2] + "," + turn, null);
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    }
}
