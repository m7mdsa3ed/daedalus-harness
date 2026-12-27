package com.daedalus.rust;

import static org.junit.Assert.*;

import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

public class TakeoverTest {

    private static String servers(String... rows) {
        return "{\"servers\":[" + String.join(",", rows) + "],\"activeId\":null}";
    }

    private static String server(String id, String url) {
        return "{\"id\":\"" + id + "\",\"url\":\"" + url + "\"}";
    }

    @Test
    public void allOfItIsTakenIntoAnEmptyStore() throws JSONException {
        JSONObject all = new JSONObject(Takeover.merge("{}", "{\"a\":\"1\"}"));
        assertEquals("1", all.getString("a"));
    }

    @Test
    public void aLaterTryLeavesWhatWasKeptSince() throws JSONException {
        String now = new JSONObject().put("a", "new").put("daedalus.servers", servers(server("2", "http://two"))).toString();
        String old = new JSONObject().put("a", "old").put("b", "old").put("daedalus.servers", new JSONObject(servers(server("1", "http://one"), server("9", "http://two"))).put("activeId", "1").toString()).toString();
        JSONObject all = new JSONObject(Takeover.merge(now, old));
        assertEquals("new", all.getString("a"));
        assertEquals("old", all.getString("b"));
        JSONObject held = new JSONObject(all.getString("daedalus.servers"));
        assertEquals(2, held.getJSONArray("servers").length());
        assertEquals("2", held.getJSONArray("servers").getJSONObject(0).getString("id"));
        assertEquals("1", held.getJSONArray("servers").getJSONObject(1).getString("id"));
        assertEquals("1", held.getString("activeId"));
    }
}
