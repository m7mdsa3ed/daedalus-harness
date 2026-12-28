package com.daedalus.rust;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.drawable.Drawable;
import android.util.AttributeSet;
import android.view.View;
import android.view.animation.LinearInterpolator;

/** The sign of what kind it is, with rings that go out from it. They stand still where the reader has animations off. */
public final class Halo extends View {

    private static final int RINGS = 3;

    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final ValueAnimator beat = ValueAnimator.ofFloat(0, 1);
    private Drawable icon;
    private int color;

    public Halo(Context context, AttributeSet attrs) {
        super(context, attrs);
        beat.setDuration(3_600);
        beat.setRepeatCount(ValueAnimator.INFINITE);
        beat.setInterpolator(new LinearInterpolator());
        beat.addUpdateListener(now -> invalidate());
    }

    void show(int icon, int color) {
        this.icon = getContext().getDrawable(icon).mutate();
        this.icon.setTint(0xFFFFFFFF);
        this.color = color & 0xFFFFFF;
        invalidate();
    }

    @Override
    public void onVisibilityAggregated(boolean seen) {
        super.onVisibilityAggregated(seen);
        if (seen && ValueAnimator.areAnimatorsEnabled()) beat.start();
        else beat.cancel();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        if (icon == null) return;
        float x = getWidth() / 2f, y = getHeight() / 2f, most = Math.min(x, y), disc = most * 0.42f;
        for (int n = 0; n < RINGS; n++) {
            float out = beat.isRunning() ? (beat.getAnimatedFraction() + (float) n / RINGS) % 1 : (n + 0.5f) / RINGS;
            paint.setColor(Math.round((1 - out) * 70) << 24 | color);
            canvas.drawCircle(x, y, disc + (most - disc) * out, paint);
        }
        paint.setColor(0xFF000000 | color);
        canvas.drawCircle(x, y, disc, paint);
        int half = Math.round(disc * 0.52f);
        icon.setBounds(Math.round(x) - half, Math.round(y) - half, Math.round(x) + half, Math.round(y) + half);
        icon.draw(canvas);
    }
}
