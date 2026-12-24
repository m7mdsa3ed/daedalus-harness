package com.daedalus.rust;

import static org.junit.Assert.*;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class BuildsTest {

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private Builds app(String install) throws IOException {
        Builds builds = new Builds(new File(folder.getRoot(), "builds"), "0.1.0", install);
        builds.start();
        return builds;
    }

    private Builds app() throws IOException {
        return app("one");
    }

    private File zip(String... names) throws IOException {
        File zip = folder.newFile();
        try (ZipOutputStream out = new ZipOutputStream(new FileOutputStream(zip))) {
            for (String name : names) {
                out.putNextEntry(new ZipEntry(name));
                out.write(1);
            }
        }
        return zip;
    }

    private void bring(Builds builds, String version) throws IOException {
        builds.unpack(zip("index.html", "snippets/a/inline0.js"), version);
        builds.next(version);
    }

    @Test
    public void aNewOneIsOpenedAndKeptOnceItStarts() throws IOException {
        Builds builds = app();
        assertNull(builds.folder());
        bring(builds, "0.2.0");
        assertEquals("0.1.0", builds.version());
        builds.take();
        assertEquals("0.2.0", builds.version());
        assertTrue(new File(builds.folder(), "snippets/a/inline0.js").isFile());
        assertTrue(builds.onTrial());
        builds.started();
        for (int n = 0; n < 5; n++) builds = app();
        assertEquals("0.2.0", builds.version());
        assertFalse(builds.onTrial());
    }

    @Test
    public void oneThatWasNotTakenIsOpenedAtTheNextStart() throws IOException {
        bring(app(), "0.2.0");
        Builds builds = app();
        assertEquals("0.2.0", builds.version());
        assertTrue(builds.onTrial());
    }

    @Test
    public void oneThatFailsGivesWayToTheLastThatStarted() throws IOException {
        Builds builds = app();
        bring(builds, "0.2.0");
        builds.take();
        builds.started();
        bring(builds, "0.3.0");
        builds.take();
        builds.failed();
        assertEquals("0.2.0", builds.version());
        assertEquals("0.3.0", builds.refused());
        builds = app();
        assertEquals("0.2.0", builds.version());
        assertFalse(new File(folder.getRoot(), "builds/0.3.0").exists());
        // It started once, so what goes wrong in it later is not this.
        builds.failed();
        assertEquals("0.2.0", builds.version());
        bring(builds, "0.3.1");
        builds.take();
        builds.started();
        assertEquals("", builds.refused());
    }

    @Test
    public void oneThatTakesTheAppDownIsGivenUpAfterAFewStarts() throws IOException {
        Builds builds = app();
        bring(builds, "0.2.0");
        builds.take();
        for (int n = 1; n < Builds.TRIES; n++) assertEquals("0.2.0", app().version());
        builds = app();
        assertEquals("0.1.0", builds.version());
        assertNull(builds.folder());
        assertEquals("0.2.0", builds.refused());
        assertFalse(builds.onTrial());
    }

    @Test
    public void anInstalledApkBringsItsOwn() throws IOException {
        Builds builds = app();
        bring(builds, "0.2.0");
        builds.take();
        builds.started();
        assertNull(app("two").folder());
        assertFalse(new File(folder.getRoot(), "builds/0.2.0").exists());
    }

    @Test
    public void oneThatIsGoneIsNotOpened() throws IOException {
        Builds builds = app();
        bring(builds, "0.2.0");
        builds.take();
        builds.started();
        Builds.delete(builds.folder());
        assertNull(app().folder());
    }

    @Test
    public void nothingIsHalfUnpacked() throws IOException {
        Builds builds = app();
        assertThrows(IOException.class, () -> builds.unpack(zip("index.html", "../../out.js"), "0.2.0"));
        assertThrows(IOException.class, () -> builds.unpack(zip("other.html"), "0.2.0"));
        assertFalse(new File(folder.getRoot(), "builds/0.2.0").exists());
        assertFalse(new File(folder.getRoot(), "out.js").exists());
    }
}
