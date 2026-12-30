import type { BaselineFinding } from './baseline.js';

export interface PredictionEntry {
  readonly findings: BaselineFinding[] | null;
  readonly truncated: boolean;
  readonly error?: string;
  /** --context-tool runs: model turns (above 1 means the tool was used). */
  readonly turns?: number | undefined;
  /** --repo-context runs only: how much context the reviewer got. */
  readonly context?: { symbols: number; hits: number; omitted: number; tooCommon: number; chars: number };
}

export type Predictions = Record<string, PredictionEntry>;

export const CACHE_DIR = 'eval/.cache';
