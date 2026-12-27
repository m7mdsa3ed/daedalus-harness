package com.daedalus.rust;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.messaging.FirebaseMessaging;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Notifications (`droid/notices.rs`). The app asks for a token and gives it to each of its servers, and Firebase wakes
 * `Messages` with what they send, whether there is an app or not.
 */
final class Notices {

    /** On the intent of a tap: the place in the app to open. */
    static final String PATH = "com.daedalus.rust.PATH";

    private static final String WANTED = "wanted";
    private static final String ASKED = "asked";
    private static final String ALL = "done failed needs other";
    /** On "notices": whether the channels made before every kind was HIGH have been dropped. */
    private static final String DROPPED = "droppedOldChannels";
    /** The one card about what is at work now, drawn in the Now Bar. Never an alert. */
    private static final String BAR = "daedalus.bar";
    private static final int BAR_REQUEST = 2978;
    /** On "notices": when the server said the card that is shown. */
    private static final String BAR_AT = "barAt";
    /** The server says a card again every 15 minutes. One it has not for this long is from a server that is gone. */
    private static final long BAR_LASTS = 40 * 60 * 1000;

    private static final int PERMISSION = 100;

    /** Where the tap on a notification leads, until the app has asked. */
    private static String opened;

    private Notices() {}

    /** Called for each activity, before anything of it is used. */
    static void attach(Activity made) {
        Bridge.listen(new Bridge.Listener() {
            /** The reader may have changed whether there are any. The app asks. */
            @Override
            public void onResume(Activity activity) {
                Bridge.send("news", "", null);
            }

            @Override
            public void onNewIntent(Activity activity, Intent intent) {
                String path = intent.getStringExtra(PATH);
                // Brought back from the list of recent apps, it comes with the tap of the last time.
                if (path == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
                synchronized (Notices.class) {
                    opened = path;
                }
                Bridge.send("news", "", null);
            }
        });
    }

    // What the app calls.

    static String state(Activity activity, String text, byte[] bytes) {
        return state(activity);
    }

    static String ask(Activity activity, String text, byte[] bytes) {
        activity.runOnUiThread(() -> ask(activity));
        return null;
    }

    static String want(Activity activity, String kinds, byte[] bytes) {
        want(activity, kinds);
        return null;
    }

    static String tryOut(Activity activity, String title, byte[] body) {
        show(activity, Notice.read(Map.of("title", title, "body", new String(body, StandardCharsets.UTF_8), "event", "turnFinished"), "done"));
        return null;
    }

    static synchronized String opened(Activity activity, String text, byte[] bytes) {
        String path = opened;
        opened = null;
        return path;
    }

    /** Answered by `token` or `noToken`, under the id it was asked with. */
    static String token(Activity activity, String id, byte[] config) {
        token(activity.getApplicationContext(), id, new String(config, StandardCharsets.UTF_8));
        return "asked";
    }

    private static SharedPreferences kept(Context context) {
        return context.getSharedPreferences("notices", Context.MODE_PRIVATE);
    }

    /** The kinds the reader wants. Kept out here, where a message is read without the app. */
    static String wanted(Context context) {
        return kept(context).getString(WANTED, ALL);
    }

    static void want(Context context, String kinds) {
        kept(context).edit().putString(WANTED, kinds).apply();
        // Turned off, so no message comes that would take the card away.
        if (kinds.isEmpty()) context.getSystemService(NotificationManager.class).cancel(BAR, 0);
    }

    /** "on", "ask" while Android would still ask the reader, or "off" when only its settings can change it. */
    static String state(Activity activity) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            boolean asks = !kept(activity).getBoolean(ASKED, false) || activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS);
            return asks ? "ask" : "off";
        }
        return activity.getSystemService(NotificationManager.class).areNotificationsEnabled() ? "on" : "off";
    }

    /** The activity resumes once the reader has answered, and the app is told then. */
    static void ask(Activity activity) {
        String state = state(activity);
        if (state.equals("ask") && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            kept(activity).edit().putBoolean(ASKED, true).apply();
            activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, PERMISSION);
        } else if (state.equals("off")) {
            activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
        }
    }

    /**
     * This phone's address at one server's Firebase project. The project is only known once the server has said it, so
     * there is no google-services.json, and each project is an app of its own beside the others.
     */
    @SuppressWarnings("deprecation")
    private static void token(Context context, String id, String config) {
        try {
            JSONObject said = new JSONObject(config);
            FirebaseOptions options = new FirebaseOptions.Builder()
                .setProjectId(said.getString("projectId"))
                .setApplicationId(said.getString("appId"))
                .setApiKey(said.getString("apiKey"))
                .setGcmSenderId(said.getString("messagingSenderId"))
                .build();
            // Deprecated for register(), which gives no token, and a token is what a server sends to.
            app(context, options).get(FirebaseMessaging.class).getToken().addOnCompleteListener(task -> {
                if (task.isSuccessful()) {
                    said("token", id, task.getResult());
                } else {
                    Exception e = task.getException();
                    said("noToken", id, e == null || e.getMessage() == null ? "Firebase gave no reason." : e.getMessage());
                }
            });
        } catch (JSONException | IllegalArgumentException e) {
            said("noToken", id, "The server's Firebase settings can't be used: " + e.getMessage());
        }
    }

    private static void said(String kind, String id, String what) {
        Bridge.send(kind, id, what.getBytes(StandardCharsets.UTF_8));
    }

    private static FirebaseApp app(Context context, FirebaseOptions options) {
        String name = options.getApplicationId() + " " + options.getApiKey();
        for (FirebaseApp app : FirebaseApp.getApps(context)) {
            if (app.getName().equals(name)) return app;
        }
        return FirebaseApp.initializeApp(context, options, name);
    }

    static void show(Context context, Notice notice) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        String channel = channel(context, manager, notice.channel);
        Intent open = new Intent(context, MainActivity.class).putExtra(PATH, notice.path);
        // Two intents that differ only in what they carry are one to Android, unless their number is another.
        PendingIntent tap = PendingIntent.getActivity(context, notice.tag.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.notice_mark)
            .setContentTitle(notice.title)
            .setContentText(notice.body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(notice.body))
            .setContentIntent(tap)
            // Shown in full over the lock screen, not only the icon until the phone is opened.
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true);
        // A plain HIGH notification, so it pops up over what is on the screen and stays out of the ongoing
        // card. A promoted ongoing one is drawn as a chip and a card instead of a heads-up alert.
        manager.notify(notice.tag, 0, builder.build());
    }

    /**
     * What is at work now, as the server says it: the one thread that is running and how far its workflow or
     * plan has got, or how many are. An ongoing card for the status bar and One UI Now Bar, silent, replaced
     * in place as the state changes, and gone the moment nothing is at work. It comes the way an alert does, so
     * it does not need the app, which Android stops once the reader has left it.
     */
    static synchronized void bar(Context context, String state, String at) {
        if (wanted(context).isEmpty()) return;
        // Messages can overtake each other, and only the newest is true.
        long when = Bar.at(at);
        if (when < kept(context).getLong(BAR_AT, 0)) return;
        kept(context).edit().putLong(BAR_AT, when).apply();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        Bar said = Bar.read(state);
        if (said == null) {
            manager.cancel(BAR, 0);
            return;
        }
        String channel = barChannel(manager);
        Intent open = new Intent(context, MainActivity.class).putExtra(PATH, said.path);
        PendingIntent tap = PendingIntent.getActivity(context, BAR_REQUEST, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.notice_mark)
            .setContentTitle(said.title)
            .setContentText(said.body)
            .setContentIntent(tap)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setTimeoutAfter(BAR_LASTS)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_STATUS);
        if (Build.VERSION.SDK_INT >= 36) {
            if (said.steps()) {
                builder.setStyle(new NotificationCompat.ProgressStyle()
                    .addProgressSegment(new NotificationCompat.ProgressStyle.Segment(said.total))
                    .setProgress(said.done)
                    .setProgressIndeterminate(false));
            } else {
                builder.setStyle(new NotificationCompat.BigTextStyle().bigText(said.body));
            }
            // Android 16's own Live Update: a chip in the status bar and a card on the lock screen.
            builder.setRequestPromotedOngoing(promotes(context));
            if (!said.chip.isEmpty()) builder.setShortCriticalText(said.chip);
        } else {
            builder.setStyle(new NotificationCompat.BigTextStyle().bigText(said.body));
            if (said.steps()) builder.setProgress(said.total, said.done, false);
        }
        manager.notify(BAR, 0, builder.build());
    }

    /**
     * Whether a Live Update is worth asking for. One UI has its Now Bar for apps on a list of Samsung's, unless the
     * reader has turned on "Live notifications for all apps" in Developer options. With that off it keeps the card
     * out, and still draws it always open.
     */
    private static boolean promotes(Context context) {
        if (!"samsung".equalsIgnoreCase(Build.MANUFACTURER)) return true;
        try {
            return Settings.Secure.getInt(context.getContentResolver(), "enable_notification_nowbar_test", 0) == 1;
        } catch (SecurityException e) {
            // Android may keep a setting it does not document from apps.
            Log.w("Notices", "Can't tell whether One UI takes Live Updates", e);
            return false;
        }
    }

    /** The bar is a status surface: quiet by design, apart from the alerts. */
    private static String barChannel(NotificationManager manager) {
        String id = "bar.v1";
        if (manager.getNotificationChannel(id) == null) {
            NotificationChannel made = new NotificationChannel(id, "Working now", NotificationManager.IMPORTANCE_LOW);
            made.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            made.setShowBadge(false);
            manager.createNotificationChannel(made);
        }
        return id;
    }

    /**
     * A channel's id carries its level: importance and lock screen visibility are fixed the moment one is made,
     * the system never raises the importance, and a deleted id brought back returns with the settings it had. A
     * kind therefore gets a new id to be HIGH, where it used to be DEFAULT.
     */
    private static String idOf(Notice.Channel channel) {
        return channel.name() + ".high";
    }

    /** Every kind is HIGH, which is what makes one pop up over what is on the screen. */
    private static NotificationChannel fresh(Notice.Channel channel) {
        String name;
        switch (channel) {
            case NEEDS:
                name = "Needs you, or failed";
                break;
            case DONE:
                name = "Turn finished";
                break;
            default:
                name = "Signals";
        }
        NotificationChannel made = new NotificationChannel(idOf(channel), name, NotificationManager.IMPORTANCE_HIGH);
        made.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        return made;
    }

    /** The channels made before every kind was HIGH, dropped once so settings show no stale row per kind. */
    private static void dropOld(Context context, NotificationManager manager) {
        SharedPreferences prefs = kept(context);
        if (prefs.getBoolean(DROPPED, false)) return;
        prefs.edit().putBoolean(DROPPED, true).apply();
        for (Notice.Channel kind : Notice.Channel.values()) manager.deleteNotificationChannel(kind.name());
    }

    /** Made when first needed. Made again it stays as the reader has set it. */
    private static String channel(Context context, NotificationManager manager, Notice.Channel channel) {
        dropOld(context, manager);
        String id = idOf(channel);
        if (manager.getNotificationChannel(id) == null) manager.createNotificationChannel(fresh(channel));
        return id;
    }
}
