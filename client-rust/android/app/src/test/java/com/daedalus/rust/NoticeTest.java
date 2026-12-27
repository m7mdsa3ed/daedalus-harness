package com.daedalus.rust;

import static org.junit.Assert.*;

import java.util.Map;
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
    public void whatHoldsAnAgentUpIsLoud() {
        for (String event : new String[] { "permissionNeeded", "questionAsked", "turnFailed" }) {
            assertEquals(Notice.Channel.NEEDS, Notice.read(Map.of("event", event), ALL).channel);
        }
        assertEquals(Notice.Channel.OTHER, Notice.read(Map.of("event", "signalError"), ALL).channel);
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

    @Test
    public void oneOfEachKindForAThread() {
        Notice first = Notice.read(Map.of("sessionId", "a", "title", "Turn finished", "body", "1"), ALL);
        Notice second = Notice.read(Map.of("sessionId", "a", "title", "Turn finished", "body", "2"), ALL);
        assertEquals(first.tag, second.tag);
        assertNotEquals(first.tag, Notice.read(Map.of("sessionId", "b", "title", "Turn finished"), ALL).tag);
        assertNotEquals(first.tag, Notice.read(Map.of("sessionId", "a", "title", "Turn failed"), ALL).tag);
    }
}
