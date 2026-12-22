import assert from 'node:assert/strict';
import test from 'node:test';
import { describeCron } from '../../public/cron.js';
import {
    sliderToLightness,
    lightnessToSlider,
    gaussianPdfNormalized,
    THEME_PRESETS,
} from '../../public/theme.js';

test('describeCron translates valid 5-field expressions into English and rejects invalid ones', () => {
    const nightly = describeCron('0 3 * * *');
    assert.equal(nightly.valid, true);
    assert.equal(nightly.text, 'At 03:00, every day (UTC)');
    assert.ok(nightly.nextRun);

    const weekdays = describeCron('33 4 * * 1-5');
    assert.equal(weekdays.valid, true);
    assert.equal(weekdays.text, 'At 04:33, Monday through Friday (UTC)');

    const invalid = describeCron('99 * * *');
    assert.equal(invalid.valid, false);
    assert.equal(invalid.nextRun, null);
});

test('Gaussian CDF lightness mapping is monotonic, invertible, and finer at extremes than mid-tones', () => {
    assert.equal(THEME_PRESETS.darcula.tokens['--bg'], '#2b2b2b');

    // Endpoints
    assert.ok(Math.abs(sliderToLightness(0) - 0) < 1e-6);
    assert.ok(Math.abs(sliderToLightness(0.5) - 0.5) < 1e-6);
    assert.ok(Math.abs(sliderToLightness(1) - 1) < 1e-6);

    // Finer rate of change near pure black/white than in the mid-tones
    const slopeEdge = sliderToLightness(0.05) - sliderToLightness(0.0);
    const slopeMid = sliderToLightness(0.55) - sliderToLightness(0.5);
    assert.ok(slopeEdge < slopeMid * 0.25, `expected fine edge slope (${slopeEdge}) << mid slope (${slopeMid})`);
    assert.ok(gaussianPdfNormalized(0.5) > gaussianPdfNormalized(0.05));

    // Round-trip invertibility
    for (const targetL of [0.05, 0.17, 0.5, 0.72, 0.96]) {
        const u = lightnessToSlider(targetL);
        const back = sliderToLightness(u);
        assert.ok(Math.abs(back - targetL) < 1e-5);
    }
});
