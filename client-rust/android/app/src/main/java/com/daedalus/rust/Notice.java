package com.daedalus.rust;

import java.util.Arrays;
import java.util.Map;

/** One message from a server, read. What it carries is `server/src/push.ts`'s. */
final class Notice {

    /** The reader sets each of these apart in Android's settings, and may silence one. */
    enum Channel {
        NEEDS,
        DONE,
        OTHER
    }

    final Channel channel;
    final String title;
    final String body;
    /** Of the same thread and the same kind there is only ever one, the newest. */
    final String tag;
    /** The place in the app it is about, or null. */
    final String path;

    private Notice(Channel channel, String title, String body, String tag, String path) {
        this.channel = channel;
        this.title = title;
        this.body = body;
        this.tag = tag;
        this.path = path;
    }

    /** Null when it is not one of the kinds in `wanted`, which are set apart by spaces. */
    static Notice read(Map<String, String> data, String wanted) {
        String kind = kind(data.getOrDefault("event", ""));
        if (!Arrays.asList(wanted.split(" ")).contains(kind)) return null;
        Channel channel = kind.equals("done") ? Channel.DONE : kind.equals("other") ? Channel.OTHER : Channel.NEEDS;
        String title = data.getOrDefault("title", "Daedalus");
        String path = path(data.get("sessionId"), data.get("path"), data.get("notificationId"));
        return new Notice(channel, title, data.getOrDefault("body", ""), (path == null ? "" : path) + ":" + title, path);
    }

    private static String kind(String event) {
        switch (event) {
            case "turnFinished":
                return "done";
            case "turnFailed":
                return "failed";
            case "permissionNeeded":
            case "questionAsked":
                return "needs";
            default:
                return "other";
        }
    }

    private static String path(String thread, String path, String id) {
        if (thread != null && thread.matches("[A-Za-z0-9_-]+")) return "/t/" + thread;
        // The server names the run, and the page has a place for what it said.
        if (path != null && path.startsWith("/signals/") && id != null && id.matches("[A-Za-z0-9_-]+")) return "/notifications/" + id;
        return path != null && path.startsWith("/") && !path.startsWith("//") ? path : null;
    }
}
