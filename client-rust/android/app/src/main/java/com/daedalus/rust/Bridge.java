package com.daedalus.rust;

import android.app.Activity;
import android.content.Intent;
import java.util.ArrayList;
import java.util.List;

/**
 * The one channel between the app and its Java (`droid/bridge.rs`).
 *
 * The app calls `static String method(Activity activity, String text, byte[] bytes)` on any class here, from a thread
 * of its own: what touches a view goes over to the main one, and null is no answer. Java answers with `send`.
 *
 * A feature hears of the activity's life by listening from its `attach`. Request codes, so that no two share one:
 * Notices 100-199, Files 200-299, Sound 300-399, Panels 400-499.
 */
final class Bridge {

    /** All on the main thread. */
    interface Listener {
        default void onResume(Activity activity) {}

        default void onPause(Activity activity) {}

        /** Also the intent the app was started with. */
        default void onNewIntent(Activity activity, Intent intent) {}

        default void onActivityResult(Activity activity, int request, int result, Intent data) {}

        default void onRequestPermissionsResult(Activity activity, int request, String[] permissions, int[] results) {}

        default void onDestroy(Activity activity) {}
    }

    private static final List<Listener> LISTENERS = new ArrayList<>();
    private static final byte[] NONE = new byte[0];

    /** The library is in, so there is somebody to tell. */
    static volatile boolean loaded;

    private Bridge() {}

    static void listen(Listener listener) {
        LISTENERS.add(listener);
    }

    /** From any thread. True when the app took it: nothing is kept for a part that is not listening. */
    static boolean send(String kind, String text, byte[] bytes) {
        return loaded && nativeSaid(kind, text == null ? "" : text, bytes == null ? NONE : bytes);
    }

    private static native boolean nativeSaid(String kind, String text, byte[] bytes);

    /** An activity has been made. Every feature starts over with it. */
    static void create(Activity activity) {
        LISTENERS.clear();
        Notices.attach(activity);
        Updates.attach(activity);
        Files.attach(activity);
        Sound.attach(activity);
        Panels.attach(activity);
    }

    private static List<Listener> listeners() {
        return new ArrayList<>(LISTENERS);
    }

    static void resume(Activity activity) {
        for (Listener one : listeners()) one.onResume(activity);
    }

    static void pause(Activity activity) {
        for (Listener one : listeners()) one.onPause(activity);
    }

    static void intent(Activity activity, Intent intent) {
        for (Listener one : listeners()) one.onNewIntent(activity, intent);
    }

    static void result(Activity activity, int request, int result, Intent data) {
        for (Listener one : listeners()) one.onActivityResult(activity, request, result, data);
    }

    static void permissions(Activity activity, int request, String[] permissions, int[] results) {
        for (Listener one : listeners()) one.onRequestPermissionsResult(activity, request, permissions, results);
    }

    static void destroy(Activity activity) {
        for (Listener one : listeners()) one.onDestroy(activity);
    }
}
