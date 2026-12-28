package com.daedalus.rust;

import static org.junit.Assert.assertArrayEquals;

import org.junit.Test;

public class ScreenTest {

    @Test
    public void aRecordingKeepsTheShapeOfTheScreenInEvenNumbers() {
        assertArrayEquals(new int[] { 576, 1280 }, Screen.fits(1080, 2400, 1280));
        assertArrayEquals(new int[] { 1280, 576 }, Screen.fits(2400, 1080, 1280));
        assertArrayEquals(new int[] { 590, 1280 }, Screen.fits(1440, 3120, 1280));
    }

    @Test
    public void aSmallScreenIsNotBlownUp() {
        assertArrayEquals(new int[] { 720, 1280 }, Screen.fits(720, 1280, 1920));
    }
}
