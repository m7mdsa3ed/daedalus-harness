package com.daedalus.rust;

import com.google.crypto.tink.subtle.Ed25519Verify;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Base64;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What is published at the update address, as `scripts/release-android.mjs` writes it. The address may be plain http
 * and the host somebody else's, so nothing in it is believed before its signature is.
 */
final class Release {

    /** A file beside the manifest: what it is called, and what has to be in it. */
    static final class Part {

        final String file;
        final long size;
        final String sha256;

        private Part(JSONObject part) throws JSONException {
            file = part.getString("file");
            size = part.getLong("size");
            sha256 = part.getString("sha256");
        }

        private String signed() {
            return "\n" + file + "\n" + size + "\n" + sha256;
        }
    }

    /** Said to the reader as it is. */
    static final class Refused extends Exception {

        Refused(String why) {
            super(why);
        }
    }

    final String version;
    /** The oldest wrapper these web files run in, by its versionCode. The APK is that wrapper. */
    final int wrapper;
    final Part web;
    final Part apk;

    private Release(JSONObject release) throws JSONException {
        version = release.getString("version");
        wrapper = release.getInt("wrapper");
        web = new Part(release.getJSONObject("web"));
        apk = new Part(release.getJSONObject("apk"));
    }

    static Release read(byte[] bytes, String key) throws Refused {
        Release release;
        byte[] signature;
        try {
            JSONObject whole = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
            release = new Release(whole);
            signature = Base64.getDecoder().decode(whole.getString("signature"));
        } catch (JSONException | IllegalArgumentException e) {
            // A host that has no such file may well answer with its front page.
            throw new Refused("There is no release at the update address.");
        }
        String signed = "daedalus-client-rust android\n" + release.version + "\n" + release.wrapper + release.web.signed() + release.apk.signed();
        try {
            new Ed25519Verify(Base64.getDecoder().decode(key.trim())).verify(signature, signed.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            throw new Refused("The release at the update address is not signed by who made this app.");
        }
        // They become names on this phone.
        boolean plain = numbers(release.version) != null && named(release.web.file, ".zip") && named(release.apk.file, ".apk");
        if (!plain) throw new Refused("The release at the update address has a name that cannot be used.");
        return release;
    }

    boolean isNewerThan(String other) {
        long[] theirs = numbers(version);
        long[] ours = numbers(other);
        if (theirs == null || ours == null) return false;
        for (int n = 0; n < 3; n++) if (theirs[n] != ours[n]) return theirs[n] > ours[n];
        return false;
    }

    private static boolean named(String file, String end) {
        return file.endsWith(end) && file.matches("[A-Za-z0-9_-][A-Za-z0-9._-]*");
    }

    private static long[] numbers(String version) {
        if (!version.matches("\\d{1,9}\\.\\d{1,9}\\.\\d{1,9}")) return null;
        String[] parts = version.split("\\.");
        return new long[] { Long.parseLong(parts[0]), Long.parseLong(parts[1]), Long.parseLong(parts[2]) };
    }
}
