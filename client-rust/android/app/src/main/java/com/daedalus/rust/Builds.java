package com.daedalus.rust;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Properties;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * The web files brought in since the APK was installed, a folder for each version, and which of them is open. A new one
 * is on trial until it has shown that it starts. One that does not gives way to the last that did.
 */
final class Builds {

    /** How often a build on trial may be opened without starting. Closing the app early counts as one, so not the first. */
    static final int TRIES = 3;

    /** The APK's own files, among the versions. */
    private static final String OWN = "";

    private final File dir;
    private final File notes;
    private final String bundled;
    private final Properties kept = new Properties();

    /** `install` is another each time an APK is installed. `bundled` is the version in it. */
    Builds(File dir, String bundled, String install) throws IOException {
        this.dir = dir;
        this.bundled = bundled;
        notes = new File(dir, "builds.properties");
        if (notes.exists()) {
            try (InputStream in = new FileInputStream(notes)) {
                kept.load(in);
            } catch (IllegalArgumentException e) {
                kept.clear();
            }
        }
        // Whoever installs an APK wants what is in it.
        if (!install.equals(kept.getProperty("install"))) {
            kept.clear();
            kept.setProperty("install", install);
        }
    }

    /** The app is starting. Takes what was brought in the last time, or gives up on what keeps failing. */
    void start() throws IOException {
        if (!get("next").isEmpty()) {
            open(get("next"));
        } else if (onTrial() && tries() >= TRIES) {
            back();
        }
        // Anything can have happened to them since.
        if (!there(get("current"))) back();
        if (onTrial()) kept.setProperty("tries", String.valueOf(tries() + 1));
        save();
        prune();
    }

    /** Where the open build is, or null for the APK's own. */
    File folder() {
        String current = get("current");
        return current.equals(OWN) ? null : new File(dir, current);
    }

    String version() {
        String current = get("current");
        return current.equals(OWN) ? bundled : current;
    }

    boolean onTrial() {
        return !get("trial").isEmpty();
    }

    /** The last one that did not start, until a newer one has. */
    String refused() {
        return get("refused");
    }

    /** Opened now instead of at the next start. */
    void take() throws IOException {
        if (get("next").isEmpty()) return;
        open(get("next"));
        kept.setProperty("tries", "1");
        save();
    }

    void started() throws IOException {
        if (!onTrial()) return;
        kept.setProperty("good", get("current"));
        for (String done : new String[] { "trial", "tries", "refused" }) kept.remove(done);
        save();
        prune();
    }

    /** The build on trial did not start. */
    void failed() throws IOException {
        if (!onTrial()) return;
        back();
        save();
    }

    /** An unpacked build, for the next start. */
    void next(String version) throws IOException {
        kept.setProperty("next", version);
        save();
    }

    /** Whole or not at all: it gets its name once everything is in it. */
    void unpack(File zip, String version) throws IOException {
        File part = new File(dir, version + ".part");
        File whole = new File(dir, version);
        delete(part);
        String root = part.getCanonicalPath() + File.separator;
        try (ZipInputStream in = new ZipInputStream(new BufferedInputStream(new FileInputStream(zip)))) {
            byte[] some = new byte[1 << 16];
            for (ZipEntry entry; (entry = in.getNextEntry()) != null; ) {
                File file = new File(part, entry.getName());
                if (!(file.getCanonicalPath() + File.separator).startsWith(root)) throw new IOException("A file in the update leaves its folder.");
                if (entry.isDirectory()) continue;
                File parent = file.getParentFile();
                if (!parent.isDirectory() && !parent.mkdirs()) throw new IOException("There is no room for the update.");
                try (FileOutputStream out = new FileOutputStream(file)) {
                    for (int n; (n = in.read(some)) > 0; ) out.write(some, 0, n);
                    out.getFD().sync();
                }
            }
        }
        if (!new File(part, "index.html").isFile()) throw new IOException("There is no page in the update.");
        delete(whole);
        if (!part.renameTo(whole)) throw new IOException("The update could not be put in its place.");
    }

    private void open(String version) {
        kept.remove("next");
        kept.setProperty("current", version);
        kept.setProperty("trial", "yes");
        kept.remove("tries");
    }

    private void back() {
        String current = get("current");
        String good = get("good");
        kept.setProperty("refused", current);
        kept.setProperty("current", !good.equals(current) && there(good) ? good : OWN);
        kept.remove("trial");
        kept.remove("tries");
    }

    private boolean there(String version) {
        return version.equals(OWN) || new File(new File(dir, version), "index.html").isFile();
    }

    private int tries() {
        try {
            return Integer.parseInt(kept.getProperty("tries", "0"));
        } catch (NumberFormatException e) {
            return TRIES;
        }
    }

    private String get(String name) {
        return kept.getProperty(name, "");
    }

    private void save() throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("There is no folder for updates.");
        File part = new File(dir, notes.getName() + ".part");
        try (FileOutputStream out = new FileOutputStream(part)) {
            kept.store((OutputStream) out, null);
            out.getFD().sync();
        }
        if (!part.renameTo(notes)) throw new IOException("The update could not be noted down.");
    }

    private void prune() {
        File[] files = dir.listFiles(File::isDirectory);
        if (files == null) return;
        for (File file : files) {
            String name = file.getName();
            if (!name.equals(get("current")) && !name.equals(get("good")) && !name.equals(get("next"))) delete(file);
        }
    }

    static void delete(File file) {
        File[] inside = file.listFiles();
        if (inside != null) for (File one : inside) delete(one);
        file.delete();
    }
}
