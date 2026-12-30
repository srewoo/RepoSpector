import { describe, expect, it } from 'vitest';
import { buildCalibration, CALIBRATION, DEFAULT_HIGH_CONFIDENCE, HIGH_CONFIDENCE, highCutoff, measuredPrecision, TIER_CALIBRATIONS, tierCalibration, tierOf } from '../src/review/calibration.js';

describe('buildCalibration', () => {
  it('counts findings and real ones per band, 100 in the last band, unscored left out', () => {
    const bands = buildCalibration([
      { confidence: 0, real: false },
      { confidence: 49, real: true },
      { confidence: 50, real: true },
      { confidence: 84, real: false },
      { confidence: 85, real: true },
      { confidence: 100, real: true },
      { real: true },
    ]);
    expect(bands.map((b) => `${b.min}-${b.max}:${b.real}/${b.findings}`)).toEqual(['0-50:1/2', '50-70:1/1', '70-85:0/1', '85-101:2/2']);
  });
});

describe('the shipped calibration', () => {
  it('covers 0 to 100 without gaps and holds the measured counts', () => {
    expect(CALIBRATION.bands.map((b) => b.min)).toEqual([0, 50, 70, 85]);
    CALIBRATION.bands.forEach((b, i) => expect(b.max).toBe(CALIBRATION.bands[i + 1]?.min ?? 101));
    expect(CALIBRATION.bands.reduce((n, b) => n + b.findings, 0)).toBe(214);
    expect(CALIBRATION.bands.every((b) => b.real <= b.findings)).toBe(true);
  });

  it('puts about 8 in 10 of the high tier and under 4 in 10 of the low bands as real', () => {
    expect(measuredPrecision(HIGH_CONFIDENCE)).toBeCloseTo(41 / 51, 5);
    expect(measuredPrecision(100)).toBeCloseTo(41 / 51, 5);
    expect(measuredPrecision(60)).toBeLessThan(0.4);
    expect(measuredPrecision(undefined)).toBeUndefined();
  });
});

describe('tierOf', () => {
  it('splits at 85 and 70', () => {
    expect([100, 85, 84, 70, 69, 0, undefined].map((c) => tierOf(c))).toEqual(['high', 'high', 'medium', 'medium', 'low', 'low', undefined]);
  });

  it('uses the cutoff of the model that scored the finding', () => {
    expect(tierOf(90, 'claude-sonnet-5-6')).toBe('medium');
    expect(tierOf(92, 'claude-sonnet-5-6')).toBe('high');
    expect(tierOf(85, 'claude-sonnet-5-5')).toBe('high');
    expect(tierOf(89, 'some-unmeasured-model')).toBe('medium');
    expect(tierOf(90, 'some-unmeasured-model')).toBe('high');
    expect(tierOf(undefined, 'claude-sonnet-5-6')).toBeUndefined();
  });
});

describe('tier calibrations', () => {
  it('give Sonnet 5.5 the cutoff its bands were measured at and unmeasured models a stricter one', () => {
    expect(highCutoff('claude-sonnet-5-5')).toBe(HIGH_CONFIDENCE);
    expect(highCutoff()).toBe(DEFAULT_HIGH_CONFIDENCE);
    expect(highCutoff('x')).toBeGreaterThan(HIGH_CONFIDENCE);
    expect(tierCalibration('x')).toBeUndefined();
  });

  it('hold one entry per model, each with at least 20 findings and a majority real', () => {
    expect(new Set(TIER_CALIBRATIONS.map((t) => t.model)).size).toBe(TIER_CALIBRATIONS.length);
    for (const t of TIER_CALIBRATIONS) {
      expect(t.findings).toBeGreaterThanOrEqual(20);
      expect(t.real / t.findings).toBeGreaterThan(0.65);
      expect(t.real).toBeLessThanOrEqual(t.findings);
    }
  });
});
