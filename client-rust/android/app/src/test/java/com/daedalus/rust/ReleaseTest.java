package com.daedalus.rust;

import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.util.Arrays;
import java.util.Base64;
import org.json.JSONObject;
import org.junit.Test;

public class ReleaseTest {

    private final KeyPair keys = pair();

    private static KeyPair pair() {
        try {
            return KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        } catch (Exception e) {
            throw new AssertionError(e);
        }
    }

    private static String key(KeyPair pair) {
        byte[] der = pair.getPublic().getEncoded();
        return Base64.getEncoder().encodeToString(Arrays.copyOfRange(der, der.length - 32, der.length)) + "\n";
    }

    private JSONObject published(String version, String web, String apk) throws Exception {
        String signed = "daedalus-client-rust android\n" + version + "\n2\n" + web + "\n10\naa\n" + apk + "\n20\nbb";
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(keys.getPrivate());
        signer.update(signed.getBytes(StandardCharsets.UTF_8));
        return new JSONObject()
            .put("version", version)
            .put("wrapper", 2)
            .put("web", new JSONObject().put("file", web).put("size", 10).put("sha256", "aa"))
            .put("apk", new JSONObject().put("file", apk).put("size", 20).put("sha256", "bb"))
            .put("signature", Base64.getEncoder().encodeToString(signer.sign()));
    }

    private Release read(JSONObject release) throws Release.Refused {
        return Release.read(release.toString().getBytes(StandardCharsets.UTF_8), key(keys));
    }

    @Test
    public void aSignedReleaseIsRead() throws Exception {
        Release release = read(published("0.10.0", "web.zip", "app.apk"));
        assertEquals("web.zip", release.web.file);
        assertEquals(20, release.apk.size);
        assertTrue(release.isNewerThan("0.9.9"));
        for (String other : new String[] { "0.10.0", "1.0.0", "nonsense" }) assertFalse(other, release.isNewerThan(other));
    }

    @Test
    public void nothingInItCanBeChanged() throws Exception {
        JSONObject[] changed = new JSONObject[7];
        for (int n = 0; n < changed.length; n++) changed[n] = published("0.2.0", "web.zip", "app.apk");
        changed[0].put("version", "9.0.0");
        changed[1].put("wrapper", 1);
        changed[2].getJSONObject("web").put("sha256", "00");
        changed[3].getJSONObject("apk").put("file", "other.apk");
        changed[4].getJSONObject("apk").put("size", 21);
        changed[5].put("signature", "AAAA");
        changed[6].remove("signature");
        for (JSONObject one : changed) assertThrows(one.toString(), Release.Refused.class, () -> read(one));
        byte[] whole = published("0.2.0", "web.zip", "app.apk").toString().getBytes(StandardCharsets.UTF_8);
        assertThrows(Release.Refused.class, () -> Release.read(whole, key(pair())));
        assertThrows(Release.Refused.class, () -> Release.read("<!doctype html>".getBytes(StandardCharsets.UTF_8), key(keys)));
    }

    @Test
    public void aNameStaysInItsFolder() throws Exception {
        for (String web : new String[] { "../web.zip", "a/web.zip", ".zip", "web.exe" }) {
            JSONObject release = published("0.2.0", web, "app.apk");
            assertThrows(web, Release.Refused.class, () -> read(release));
        }
        JSONObject release = published("../0.2.0", "web.zip", "app.apk");
        assertThrows(Release.Refused.class, () -> read(release));
    }
}
