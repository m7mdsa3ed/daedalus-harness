package com.daedalus.rust;

import static org.junit.Assert.*;

import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import org.junit.Test;

public class NoticeTest {

    private static final String ALL = "done failed needs other";

    @Test
    public void aTurnOpensItsThread() {
        Notice notice = Notice.read(Map.of("event", "turnFinished", "title", "Turn finished", "body", "Fix the build", "sessionId", "a-1"), ALL);
        assertEquals("/t/a-1", notice.path);
        assertEquals("Turn finished", notice.title);
        assertEquals("Fix the build", notice.body);
        assertEquals(Notice.Channel.DONE, notice.channel);
    }

    @Test
    public void eachKindHasItsOwnChannel() {
        assertEquals(Notice.Channel.PERMISSION, Notice.read(Map.of("event", "permissionNeeded"), ALL).channel);
        assertEquals(Notice.Channel.QUESTION, Notice.read(Map.of("event", "questionAsked"), ALL).channel);
        assertEquals(Notice.Channel.FAILED, Notice.read(Map.of("event", "turnFailed"), ALL).channel);
        for (String event : new String[] { "signalError", "signalWarn", "" }) {
            assertEquals(Notice.Channel.OTHER, Notice.read(Map.of("event", event), ALL).channel);
        }
    }

    @Test
    public void onlyWhatWaitsForTheReaderFillsTheScreen() {
        for (String event : new String[] { "permissionNeeded", "questionAsked" }) {
            assertTrue(Notice.read(Map.of("event", event), ALL + " urgent").urgent);
            assertFalse(Notice.read(Map.of("event", event), ALL).urgent);
            assertNull(Notice.read(Map.of("event", event), "done failed other urgent"));
        }
        for (String event : new String[] { "turnFinished", "turnFailed", "signalError" }) {
            assertFalse(Notice.read(Map.of("event", event), ALL + " urgent").urgent);
        }
    }

    @Test
    public void aSignalMayAskForTheScreen() {
        Map<String, String> asks = Map.of("event", "signalWarn", "urgent", "1");
        assertTrue(Notice.read(asks, "other urgent").urgent);
        assertFalse(Notice.read(asks, "other").urgent);
        assertEquals(Notice.Channel.OTHER, Notice.read(asks, "other urgent").channel);
    }

    @Test
    public void onlyWhatIsWanted() {
        assertNull(Notice.read(Map.of("event", "turnFinished"), "failed needs other"));
        assertNull(Notice.read(Map.of("event", "questionAsked"), "done failed other"));
        assertNotNull(Notice.read(Map.of("event", "turnFailed"), "failed"));
        for (String event : new String[] { "turnFinished", "signalWarn", "" }) assertNull(Notice.read(Map.of("event", event), ""));
    }

    @Test
    public void aPathStaysInTheApp() {
        assertEquals("/signals/s/runs/r", Notice.read(Map.of("path", "/signals/s/runs/r"), ALL).path);
        for (String path : new String[] { "//elsewhere", "https://elsewhere", "" }) assertNull(Notice.read(Map.of("path", path), ALL).path);
        assertNull(Notice.read(Map.of("sessionId", "a/../b"), ALL).path);
    }

    @Test
    public void aSignalOpensWhatItSaid() {
        assertEquals("/notifications/n-1", Notice.read(Map.of("path", "/signals/s/runs/r", "notificationId", "n-1"), ALL).path);
        assertEquals("/signals/s/runs/r", Notice.read(Map.of("path", "/signals/s/runs/r", "notificationId", "../x"), ALL).path);
        assertEquals("/reports/k", Notice.read(Map.of("path", "/reports/k", "notificationId", "n-1"), ALL).path);
    }

    private static Map<String, String> asks(String request) {
        Map<String, String> data = new HashMap<>(Map.of("event", "permissionNeeded", "title", "Permission needed", "body", "Fix the build", "sessionId", "a", "thread", "Fix the build"));
        data.putAll(Map.of("agent", "Codex", "project", "harness", "detail", "git push", "ask", "a:" + request, "askedAt", "100", "allow", "yes", "deny", "no", "server", "s"));
        return data;
    }

    @Test
    public void aRequestSaysWhatItAsksOnlyWhereThatMayBeRead() {
        Notice open = Notice.read(asks("r1"), ALL + " urgent details");
        assertEquals("Permission needed", open.label);
        assertEquals("Fix the build", open.headline);
        assertEquals("Codex in harness", open.place);
        assertEquals("git push", open.card());
        assertEquals("Fix the build\ngit push", open.body);
        assertEquals("yes", open.allow);
        Notice kept = Notice.read(asks("r1"), ALL + " urgent");
        assertEquals("", kept.card());
        assertEquals("Fix the build", kept.body);
        assertNull(kept.allow);
        assertNull(kept.deny);
    }

    @Test
    public void aRequestIsTakenBackOnceItsServerSaysSo() {
        Notice notice = Notice.read(asks("r1"), ALL);
        assertTrue(notice.settled("s", Set.of("a:r2"), 101));
        assertFalse(notice.settled("s", Set.of("a:r1"), 101));
        assertFalse("asked after the server looked", notice.settled("s", Set.of(), 100));
        assertFalse("another server's", notice.settled("t", Set.of(), 101));
        assertFalse(notice.settled(null, Set.of(), 101));
        assertFalse("not a request", Notice.read(Map.of("event", "turnFinished", "server", "s"), ALL).settled("s", Set.of(), 101));
        assertNotEquals(notice.tag, Notice.read(asks("r2"), ALL).tag);
    }

    @Test
    public void aSignalIsNotNamedTwice() {
        Notice named = Notice.read(Map.of("event", "signalWarn", "title", "Watcher \u2014 Access is back", "headline", "Access is back", "source", "Watcher", "body", "Go on"), ALL);
        assertEquals("Watcher", named.label);
        assertEquals("Access is back", named.headline);
        assertEquals("Go on", named.card());
        assertEquals("Signal", Notice.read(Map.of("event", "signalWarn", "title", "Test", "headline", "Test", "source", "Test"), ALL).label);
        // A server from before the parts were sent.
        assertEquals("Watcher: back", Notice.read(Map.of("event", "signalWarn", "title", "Watcher: back"), ALL).headline);
    }

    @Test
    public void oneOfEachKindForAThread() {
        Notice first = Notice.read(Map.of("sessionId", "a", "title", "Turn finished", "body", "1"), ALL);
        Notice second = Notice.read(Map.of("sessionId", "a", "title", "Turn finished", "body", "2"), ALL);
        assertEquals(first.tag, second.tag);
        assertNotEquals(first.tag, Notice.read(Map.of("sessionId", "b", "title", "Turn finished"), ALL).tag);
        assertNotEquals(first.tag, Notice.read(Map.of("sessionId", "a", "title", "Turn failed"), ALL).tag);
    }
}
