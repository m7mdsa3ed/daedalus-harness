package com.daedalus.rust;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.os.Bundle;
import android.os.Process;

/**
 * Ends the app's process and opens it again, so that another library can be loaded. It runs in a process of its own
 * (the manifest), since one that ends itself cannot count on being opened again.
 */
public final class Restart extends Activity {

    static final String PID = "pid";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        int app = getIntent().getIntExtra(PID, 0);
        if (app > 0) Process.killProcess(app);
        startActivity(Intent.makeRestartActivityTask(new ComponentName(this, MainActivity.class)));
        finish();
        Runtime.getRuntime().exit(0);
    }
}
