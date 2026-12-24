package com.daedalus.rust;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.NotificationCompat;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.messaging.FirebaseMessaging;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Notifications, which a WebView has none of. The page asks for a token and gives it to each of its servers, and
 * Firebase wakes `Messages` with what they send, whether there is a page or not.
 */
final class Notices {

    /** On the intent of a tap: the place in the app to open. */
    static final String PATH = "com.daedalus.rust.PATH";

    private static final String WANTED = "wanted";
    private static final String ASKED = "asked";
    private static final String ALL = "done failed needs other";

    interface Answer {
        /** One of the two is null. */
        void token(String token, String why);
    }

    private Notices() {}

    private static SharedPreferences kept(Context context) {
        return context.getSharedPreferences("notices", Context.MODE_PRIVATE);
    }

    /** The kinds the reader wants. Kept out here, where a message is read without the page. */
    static String wanted(Context context) {
        return kept(context).getString(WANTED, ALL);
    }

    static void want(Context context, String kinds) {
        kept(context).edit().putString(WANTED, kinds).apply();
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

    /** The activity resumes once the reader has answered, and the page is told then. */
    static void ask(Activity activity) {
        String state = state(activity);
        if (state.equals("ask") && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            kept(activity).edit().putBoolean(ASKED, true).apply();
            activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 0);
        } else if (state.equals("off")) {
            activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
        }
    }

    /**
     * This phone's address at one server's Firebase project. The project is only known once the server has said it, so
     * there is no google-services.json, and each project is an app of its own beside the others.
     */
    static void token(Context context, String config, Answer answer) {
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
                    answer.token(task.getResult(), null);
                } else {
                    Exception e = task.getException();
                    answer.token(null, e == null || e.getMessage() == null ? "Firebase gave no reason." : e.getMessage());
                }
            });
        } catch (JSONException | IllegalArgumentException e) {
            answer.token(null, "The server's Firebase settings can't be used: " + e.getMessage());
        }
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
        String channel = channel(manager, notice.channel);
        Intent open = new Intent(context, MainActivity.class).putExtra(PATH, notice.path);
        // Two intents that differ only in what they carry are one to Android, unless their number is another.
        PendingIntent tap = PendingIntent.getActivity(context, notice.tag.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        manager.notify(notice.tag, 0, new NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.notice_mark)
            .setContentTitle(notice.title)
            .setContentText(notice.body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(notice.body))
            .setContentIntent(tap)
            .setAutoCancel(true)
            .build());
    }

    /** Made when first needed. Made again it stays as the reader has set it. */
    private static String channel(NotificationManager manager, Notice.Channel channel) {
        String name;
        int importance = NotificationManager.IMPORTANCE_DEFAULT;
        switch (channel) {
            case NEEDS:
                name = "Needs you, or failed";
                importance = NotificationManager.IMPORTANCE_HIGH;
                break;
            case DONE:
                name = "Turn finished";
                break;
            default:
                name = "Signals";
        }
        manager.createNotificationChannel(new NotificationChannel(channel.name(), name, importance));
        return channel.name();
    }
}
