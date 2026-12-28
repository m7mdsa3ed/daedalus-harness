package com.daedalus.rust;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.Set;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * One the reader wants to be reminded of comes again after a while, unless it was answered by then. Android may take a
 * few minutes longer to save power, and forgets it when the phone is restarted.
 */
public class Again extends BroadcastReceiver {

    static final int MINUTES = 10;

    private static final String TAG = "tag";

    /** The messages that are to come again, by their tag. */
    private static SharedPreferences kept(Context context) {
        return context.getSharedPreferences("again", Context.MODE_PRIVATE);
    }

    static void later(Context context, Notice notice) {
        kept(context).edit().putString(notice.tag, new JSONObject(notice.data).toString()).apply();
        PendingIntent then = PendingIntent.getBroadcast(context, notice.tag.hashCode(), new Intent(context, Again.class).putExtra(TAG, notice.tag), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        context.getSystemService(AlarmManager.class).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + MINUTES * 60_000L, then);
        Notices.drop(context, notice);
    }

    /** Its alarm still goes off, and finds nothing. */
    static void settle(Context context, String server, Set<String> open, long at) {
        for (String tag : kept(context).getAll().keySet()) {
            Notice notice = read(context, tag);
            if (notice == null || notice.settled(server, open, at)) kept(context).edit().remove(tag).apply();
        }
    }

    private static Notice read(Context context, String tag) {
        String said = kept(context).getString(tag, null);
        if (said == null) return null;
        try {
            JSONObject data = new JSONObject(said);
            Map<String, String> message = new HashMap<>();
            for (Iterator<String> keys = data.keys(); keys.hasNext(); ) {
                String key = keys.next();
                message.put(key, data.getString(key));
            }
            return Notice.read(message, Notices.wanted(context));
        } catch (JSONException e) {
            Log.w("Again", "Can't read what was to come again", e);
            return null;
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        String tag = intent.getStringExtra(TAG);
        Notice notice = read(context, tag);
        kept(context).edit().remove(tag).apply();
        if (notice != null) Notices.show(context, notice);
    }
}
