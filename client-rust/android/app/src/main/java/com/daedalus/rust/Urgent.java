package com.daedalus.rust;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.widget.Chronometer;
import android.widget.TextView;
import android.widget.Toast;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.util.List;

/**
 * What waits for the reader, over the whole screen and over the lock: an agent's request, or a signal that asked for
 * it. It shows one at a time of those that are still among the notifications. A request is answered from here, but only
 * once the phone is unlocked, and by the page (`Notices.answer`). Put off, the notifications stay.
 */
public class Urgent extends Activity {

    /** Android takes a notification away a moment after it was told to, and lists it until then. */
    private static final long SETTLES = 250;
    /** It can come up under a finger that was after something else, so an answer is not taken at once. */
    private static final long GUARD = 700;

    /** The one that is up. Only the main thread touches it. */
    private static Urgent up;

    private List<Notice> waiting = List.of();
    private Notice now;
    /** The tag of the one that is drawn. */
    private String drawn;
    private long drawnAt;

    static Intent about(Context context, Notice notice) {
        return new Intent(context, Urgent.class).putExtras(Notices.pack(notice));
    }

    /** The notifications have changed. */
    static void moved() {
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            if (up != null && !up.isFinishing()) up.look();
        }, SETTLES);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        WindowCompat.enableEdgeToEdge(getWindow());
        setContentView(R.layout.urgent);
        boolean light = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        bars.setAppearanceLightStatusBars(light);
        bars.setAppearanceLightNavigationBars(light);
        findViewById(R.id.urgent_allow).setOnClickListener(view -> enter(now.allow));
        findViewById(R.id.urgent_deny).setOnClickListener(view -> enter(now.deny));
        findViewById(R.id.urgent_open).setOnClickListener(view -> enter(null));
        findViewById(R.id.urgent_again).setOnClickListener(view -> again());
        findViewById(R.id.urgent_later).setOnClickListener(view -> finishAndRemoveTask());
        findViewById(R.id.urgent_count).setOnClickListener(view -> show(waiting.get((place() + 1) % waiting.size())));
        up = this;
        turnTo(getIntent());
    }

    /** Another one has come while this is up. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        turnTo(intent);
    }

    @Override
    protected void onDestroy() {
        if (up == this) up = null;
        super.onDestroy();
    }

    private void turnTo(Intent intent) {
        now = Notices.unpack(this, intent.getExtras());
        look();
    }

    /** Stay with the one that is shown while it is there, and go once none is. */
    private void look() {
        waiting = Notices.shown(this);
        waiting.removeIf(notice -> !notice.urgent);
        if (waiting.isEmpty()) finishAndRemoveTask();
        else show(waiting.get(Math.max(0, place())));
    }

    private int place() {
        for (int n = 0; n < waiting.size(); n++) {
            if (now != null && waiting.get(n).tag.equals(now.tag)) return n;
        }
        return -1;
    }

    private void show(Notice notice) {
        now = notice;
        boolean answers = notice.allow != null;
        int color = notice.channel.color & 0xFFFFFF;
        ((Halo) findViewById(R.id.urgent_halo)).show(notice.channel.icon, color);
        findViewById(R.id.urgent_glow).setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, new int[] { 0x59000000 | color, 0x1F000000 | color, color }));
        say(R.id.urgent_label, notice.label).setBackgroundTintList(ColorStateList.valueOf(0x38000000 | color));
        say(R.id.urgent_headline, notice.headline);
        say(R.id.urgent_place, notice.place);
        // A command is read letter by letter.
        boolean code = notice.channel == Notice.Channel.PERMISSION;
        TextView card = say(R.id.urgent_card, notice.card());
        card.setTypeface(getResources().getFont(code ? R.font.jetbrains_mono : R.font.figtree_medium));
        card.setTextSize(code ? 15 : 18);

        Chronometer since = findViewById(R.id.urgent_since);
        since.setVisibility(notice.asked > 0 ? View.VISIBLE : View.GONE);
        // The server's clock may be ahead of this one.
        since.setBase(SystemClock.elapsedRealtime() - Math.max(0, System.currentTimeMillis() - notice.asked));
        if (notice.asked > 0) since.start();
        else since.stop();

        findViewById(R.id.urgent_answers).setVisibility(answers ? View.VISIBLE : View.GONE);
        TextView open = findViewById(R.id.urgent_open);
        // With an answer over it, going to look is the second thing to do.
        open.setText(answers ? "Open the thread" : notice.channel == Notice.Channel.QUESTION ? "Answer" : "Open");
        open.setBackgroundResource(answers ? R.drawable.urgent_soft : R.drawable.urgent_main);
        open.setTextColor(getColor(answers ? R.color.splash_mark : R.color.splash_ground));

        String place = (place() + 1) + " of " + waiting.size();
        TextView count = findViewById(R.id.urgent_count);
        count.setVisibility(waiting.size() > 1 ? View.VISIBLE : View.GONE);
        count.setText(place + "  \u203a");
        count.setContentDescription(place + ", show the next");
        if (!notice.tag.equals(drawn)) {
            drawnAt = SystemClock.elapsedRealtime();
            arrive();
        }
        drawn = notice.tag;
    }

    private TextView say(int id, String words) {
        TextView view = findViewById(id);
        view.setText(words);
        view.setVisibility(words.isEmpty() ? View.GONE : View.VISIBLE);
        return view;
    }

    /** Its parts come up one after the other. */
    private void arrive() {
        if (!ValueAnimator.areAnimatorsEnabled()) return;
        ViewGroup parts = findViewById(R.id.urgent_parts);
        float rise = 18 * getResources().getDisplayMetrics().density;
        for (int n = 0; n < parts.getChildCount(); n++) {
            View part = parts.getChildAt(n);
            part.animate().cancel();
            part.setAlpha(0);
            part.setTranslationY(rise);
            part.animate().alpha(1).translationY(0).setStartDelay(60L * n).setDuration(360).setInterpolator(new DecelerateInterpolator(2)).start();
        }
    }

    private void again() {
        Again.later(this, now);
        Toast.makeText(this, "It comes again in about " + Again.MINUTES + " minutes", Toast.LENGTH_SHORT).show();
        moved();
    }

    /** Into the app, with the reader's answer if there is one, to the one that was read when it was pressed. */
    private void enter(String option) {
        if (option != null && SystemClock.elapsedRealtime() - drawnAt < GUARD) return;
        Notice notice = now;
        KeyguardManager lock = getSystemService(KeyguardManager.class);
        if (!lock.isKeyguardLocked()) {
            enter(notice, option);
            return;
        }
        // Not unlocked after all, this stays where it is.
        lock.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
            @Override
            public void onDismissSucceeded() {
                enter(notice, option);
            }
        });
    }

    private void enter(Notice notice, String option) {
        if (option != null) Notices.answer(notice, option);
        Notices.drop(this, notice);
        startActivity(new Intent(this, MainActivity.class).putExtra(Notices.PATH, notice.path));
        finishAndRemoveTask();
    }
}
