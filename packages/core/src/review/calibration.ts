/**
 * What the verifier's confidence score means in practice: the share of findings in each score band
 * that the judge matched to a known defect. Measured, not assumed. It moves precision from "whatever
 * the whole list gives" to a tier the user can rely on, without deleting anything.
 */
export interface CalibrationBand {
  /** Inclusive lower and exclusive upper bound on the 0–100 confidence (the last band includes 100). */
  readonly min: number;
  readonly max: number;
  readonly findings: number;
  readonly real: number;
}

export interface ConfidenceCalibration {
  readonly model: string;
  readonly measuredOn: string;
  readonly asOf: string;
  readonly bands: readonly CalibrationBand[];
}

export const CALIBRATION_EDGES: readonly number[] = [0, 50, 70, 85, 101];

/** Counts findings and real ones per band. Findings without a score are left out. */
export function buildCalibration(scored: readonly { readonly confidence?: number | undefined; readonly real: boolean }[], edges: readonly number[] = CALIBRATION_EDGES): CalibrationBand[] {
  return edges.slice(0, -1).map((min, i) => {
    const max = edges[i + 1] as number;
    const inBand = scored.filter((s) => s.confidence !== undefined && s.confidence >= min && s.confidence < max);
    return { min, max, findings: inBand.length, real: inBand.filter((s) => s.real).length };
  });
}

/**
 * The shipped default pipeline (RECALL_PROMPT review, VERIFY_PROMPT verifier, Claude Sonnet 5.5) on
 * all 50 Martian pull requests: runs pilot-ext-s55-recall and heldout-ext-s55-recall, judge Claude
 * Sonnet 4.5, one vote. Reproduce with `rank calibrate --run <dir> --run <dir>`.
 *
 * Read with care: "real" means the judge matched a labelled defect, so real but unlabelled bugs count
 * as false (the true shares are somewhat higher); the 13 pilot pull requests were used to choose the
 * review prompt (held-out only, the top band is 30 of 40 = 75%); other models may score differently.
 * The same shape held on four other stored runs with different review prompts (top band 71–81%).
 */
export const CALIBRATION: ConfidenceCalibration = {
  model: 'claude-sonnet-5-5',
  measuredOn: '50 Martian pull requests (13 pilot + 37 held-out), judge Claude Sonnet 4.5',
  asOf: '2026-11-25',
  bands: [
    { min: 0, max: 50, findings: 67, real: 24 },
    { min: 50, max: 70, findings: 65, real: 25 },
    { min: 70, max: 85, findings: 31, real: 17 },
    { min: 85, max: 101, findings: 51, real: 41 },
  ],
};

/**
 * Where the high tier starts, per verifier model. Models hand out high scores at different rates, so
 * one cutoff does not carry over (measured 2026-12-24: at 85, Sonnet 5.5 puts 75% real findings in the
 * tier on held-out pull requests, Sonnet 5.6 63% and Haiku 5.5 61%).
 *
 * `findings` / `real` are the 37 held-out Martian pull requests at or above the cutoff. `pipeline`: the
 * model reviewed and verified. `verifier`: it only re-scored Sonnet 5.5's findings, and its cutoff was
 * picked on that same data, so read those two as estimates. The Sonnet 5.6 cutoff was fixed from
 * verifier-only data before its pipeline run (judge Haiku 5.5, which agrees with the earlier judge on
 * 97.8% of pairs and is slightly lenient).
 */
export interface TierCalibration {
  readonly model: string;
  readonly high: number;
  readonly findings: number;
  readonly real: number;
  readonly basis: 'pipeline' | 'verifier';
}

export const TIER_CALIBRATIONS: readonly TierCalibration[] = [
  { model: 'claude-sonnet-5-5', high: 85, findings: 40, real: 30, basis: 'pipeline' },
  { model: 'claude-sonnet-5-6', high: 92, findings: 43, real: 30, basis: 'pipeline' },
  { model: 'claude-haiku-5-5', high: 90, findings: 35, real: 28, basis: 'verifier' },
  { model: 'claude-opus-5-5', high: 90, findings: 20, real: 15, basis: 'verifier' },
];

/** The Sonnet 5.5 cutoff: the model the bands in CALIBRATION were measured on. */
export const HIGH_CONFIDENCE = 85;
/** For a model nobody measured: stricter than Sonnet 5.5's, since every other measured model needed more. */
export const DEFAULT_HIGH_CONFIDENCE = 90;
export const MEDIUM_CONFIDENCE = 70;

export type ConfidenceTier = 'high' | 'medium' | 'low';

export function tierCalibration(model: string | undefined): TierCalibration | undefined {
  return TIER_CALIBRATIONS.find((t) => t.model === model);
}

/** The confidence at which the high tier starts for the model that scored the findings. */
export function highCutoff(model?: string): number {
  return tierCalibration(model)?.high ?? DEFAULT_HIGH_CONFIDENCE;
}

/**
 * The tier of a verifier confidence; undefined when the finding has no score. Pass the model that
 * scored it; without one the Sonnet 5.5 cutoff applies.
 */
export function tierOf(confidence: number | undefined, model: string = CALIBRATION.model): ConfidenceTier | undefined {
  if (confidence === undefined) return undefined;
  return confidence >= highCutoff(model) ? 'high' : confidence >= MEDIUM_CONFIDENCE ? 'medium' : 'low';
}

/** Measured share of real findings at this confidence, or undefined when unmeasured (no score, or an empty band). */
export function measuredPrecision(confidence: number | undefined, calibration: ConfidenceCalibration = CALIBRATION): number | undefined {
  if (confidence === undefined) return undefined;
  const band = calibration.bands.find((b) => confidence >= b.min && confidence < b.max);
  return band && band.findings > 0 ? band.real / band.findings : undefined;
}
