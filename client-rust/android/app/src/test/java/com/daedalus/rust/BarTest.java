package com.daedalus.rust;

import static org.junit.Assert.*;

import org.junit.Test;

public class BarTest {

    @Test
    public void nothingIsNoCard() {
        assertNull(Bar.read(""));
        assertNull(Bar.read(null));
        assertNull(Bar.read("{}"));
    }

    @Test
    public void aThreadWithNoStepsSaysWhatItIsDoing() {
        Bar bar = Bar.read("{\"title\":\"Fix the build\",\"body\":\"Working\",\"short\":\"Working\",\"path\":\"/t/a-1\",\"progress\":null}");
        assertEquals("Fix the build", bar.title);
        assertEquals("Working", bar.body);
        assertEquals("Working", bar.chip);
        assertEquals("/t/a-1", bar.path);
        assertFalse(bar.steps());
    }

    @Test
    public void aTimeThatIsNoneIsTheOldest() {
        assertEquals(1798310367326L, Bar.at("1798310367326"));
        assertEquals(0, Bar.at(null));
        assertEquals(0, Bar.at("soon"));
    }

    @Test
    public void stepsAreDoneOfTotal() {
        Bar bar = Bar.read("{\"title\":\"Deploy\",\"body\":\"Deploy pipeline \u00b7 2/5 steps\",\"short\":\"2/5\",\"path\":\"/t/b\",\"progress\":{\"done\":2,\"total\":5}}");
        assertTrue(bar.steps());
        assertEquals(2, bar.done);
        assertEquals(5, bar.total);
        assertEquals("/t/b", bar.path);
        assertEquals("2/5", bar.chip);
    }
}
