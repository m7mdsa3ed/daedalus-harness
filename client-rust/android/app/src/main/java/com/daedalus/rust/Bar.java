package com.daedalus.rust;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * What is at work now, as the server says it: the live card's title, body, chip text and how many steps of its
 * workflow or plan are done. Written by server/src/live-card.ts.
 */
final class Bar {

    final String title;
    final String body;
    /** What the status bar chip says, where one is drawn. */
    final String chip;
    /** The place in the app it is about, or "/" when several are at work. */
    final String path;
    /** Steps done of all, or -1 when it is not a count of steps. */
    final int done;
    final int total;

    private Bar(String title, String body, String chip, String path, int done, int total) {
        this.title = title;
        this.body = body;
        this.chip = chip;
        this.path = path;
        this.done = done;
        this.total = total;
    }

    /** Null when nothing is at work, or the answer names nothing. */
    static Bar read(String state) {
        if (state == null || state.isEmpty()) return null;
        try {
            JSONObject said = new JSONObject(state);
            String title = said.optString("title", "");
            if (title.isEmpty()) return null;
            JSONObject progress = said.optJSONObject("progress");
            int done = progress == null ? -1 : progress.optInt("done", -1);
            int total = progress == null ? 0 : progress.optInt("total", 0);
            String path = said.optString("path", "/");
            return new Bar(title, said.optString("body", ""), said.optString("short", ""), path.isEmpty() ? "/" : path, done, total);
        } catch (JSONException e) {
            return null;
        }
    }

    /** When the server said it, or 0. */
    static long at(String said) {
        try {
            return said == null ? 0 : Long.parseLong(said);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    /** Whether it says how far something has got: a workflow's steps or a plan's. */
    boolean steps() {
        return done >= 0 && total > 0;
    }
}
