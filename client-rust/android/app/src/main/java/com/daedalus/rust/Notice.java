package com.daedalus.rust;

import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** One message from a server, read. What it carries is `server/src/push.ts`'s. */
final class Notice {

    /** In `wanted` beside the kinds: one that waits for the reader may fill the screen. */
    private static final String URGENT = "urgent";
    /** Beside them too: what an agent asks may be read on the lock screen. */
    private static final String DETAILS = "details";

    /** The reader sets each of these apart in Android's settings, and may silence one. */
    enum Channel {
        PERMISSION("needs", "Permission needed", "Permission needed", R.drawable.notice_permission, 0xFFD97706, 0, 300, 150, 300, 150, 300),
        QUESTION("needs", "Questions", "Question", R.drawable.notice_question, 0xFF2563EB, 0, 300, 150, 300),
        FAILED("failed", "Turn failed", "Turn failed", R.drawable.notice_failed, 0xFFDC2626, 0, 700),
        DONE("done", "Turn finished", "Turn finished", R.drawable.notice_done, 0xFF16A34A),
        OTHER("other", "Signals", "Signal", R.drawable.notice_signal, 0xFF0D9488);

        /** What the page calls it, which has one setting for a permission and a question. */
        final String kind;
        /** The channel's name in Android's settings, and what one of them is. */
        final String says;
        final String label;
        final int icon;
        final int color;
        /** Waits and shakes by turns, in milliseconds. Empty is the phone's own. */
        final long[] shakes;

        Channel(String kind, String says, String label, int icon, int color, long... shakes) {
            this.kind = kind;
            this.says = says;
            this.label = label;
            this.icon = icon;
            this.color = color;
            this.shakes = shakes;
        }
    }

    final Channel channel;
    final String title;
    final String body;
    /** Of the same thread and the same kind there is only ever one, the newest. */
    final String tag;
    /** The place in the app it is about, or null. */
    final String path;
    /** It waits for the reader, who wants the whole screen for that. */
    final boolean urgent;
    /** What the full screen says of it, each part in a place of its own. Any of them may be empty. */
    final String label;
    final String headline;
    final String place;
    /** What is asked: the command, or the question. Empty too when the reader keeps that off the lock screen. */
    final String detail;
    /** The request it is about, or null. Such a one is taken back once it was answered anywhere. */
    final String ask;
    /** When that was asked, as its server says it. */
    final long asked;
    /** The options that say yes and no to it, or null. */
    final String allow;
    final String deny;
    /** The message itself, from which this can be read again. */
    final Map<String, String> data;

    private Notice(Map<String, String> data, Channel channel, boolean urgent, boolean details) {
        this.data = data;
        this.channel = channel;
        this.urgent = urgent;
        title = data.getOrDefault("title", "Daedalus");
        path = path(data.get("sessionId"), data.get("path"), data.get("notificationId"));
        ask = data.get("ask");
        asked = Bar.at(data.get("askedAt"));
        detail = details ? data.getOrDefault("detail", "") : "";
        // What is not shown is not answered from here.
        boolean answers = ask != null && !detail.isEmpty() && data.containsKey("allow") && data.containsKey("deny");
        allow = answers ? data.get("allow") : null;
        deny = answers ? data.get("deny") : null;
        String said = data.getOrDefault("body", "");
        // Two requests of a thread are two notifications: each has its own answer.
        tag = (path == null ? "" : path) + ":" + (ask == null ? title : ask);
        String thread = data.get("thread");
        if (thread != null) {
            label = title;
            headline = thread;
            place = join(data.get("agent"), data.get("project"));
            // The question at the end of a turn is in the body as well.
            body = detail.isEmpty() ? thread : thread + "\n" + detail;
        } else {
            headline = data.getOrDefault("headline", title);
            String source = data.getOrDefault("source", "");
            label = source.isEmpty() || source.equals(headline) ? channel.label : source;
            place = "";
            body = said;
        }
    }

    /** What the full screen has in its card. */
    String card() {
        return data.containsKey("thread") ? detail : body;
    }

    /** Whether the server it is from says it was answered. One asked after that was said is not in `open` yet. */
    boolean settled(String server, Set<String> open, long at) {
        return ask != null && server != null && server.equals(data.get("server")) && asked < at && !open.contains(ask);
    }

    private static String join(String agent, String project) {
        if (agent == null || project == null) return agent != null ? agent : project != null ? project : "";
        return agent + " in " + project;
    }

    /** Null when it is not one of the kinds in `wanted`, which are set apart by spaces. */
    static Notice read(Map<String, String> data, String wanted) {
        Channel channel = channel(data.getOrDefault("event", ""));
        List<String> kinds = Arrays.asList(wanted.split(" "));
        if (!kinds.contains(channel.kind)) return null;
        // An agent that is held up always is. A signal says so of itself.
        boolean urgent = kinds.contains(URGENT) && (channel.kind.equals("needs") || "1".equals(data.get(URGENT)));
        return new Notice(data, channel, urgent, kinds.contains(DETAILS));
    }

    private static Channel channel(String event) {
        switch (event) {
            case "turnFinished":
                return Channel.DONE;
            case "turnFailed":
                return Channel.FAILED;
            case "permissionNeeded":
                return Channel.PERMISSION;
            case "questionAsked":
                return Channel.QUESTION;
            default:
                return Channel.OTHER;
        }
    }

    private static String path(String thread, String path, String id) {
        if (thread != null && thread.matches("[A-Za-z0-9_-]+")) return "/t/" + thread;
        // The server names the run, and the page has a place for what it said.
        if (path != null && path.startsWith("/signals/") && id != null && id.matches("[A-Za-z0-9_-]+")) return "/notifications/" + id;
        return path != null && path.startsWith("/") && !path.startsWith("//") ? path : null;
    }
}
