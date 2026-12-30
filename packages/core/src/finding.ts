import { z } from 'zod';

export const SEVERITIES = ['high', 'medium', 'low', 'nit'] as const;
export const CATEGORIES = ['logic', 'security', 'concurrency', 'requirements', 'rules', 'duplication', 'tests'] as const;

export type Severity = (typeof SEVERITIES)[number];
export type Category = (typeof CATEGORIES)[number];

/**
 * A repo-relative POSIX path with no traversal, no absolute or drive prefix, no backslashes and no
 * control characters (a line break in a path could forge a diff header or a prompt line). `.git` is
 * refused in any letter case: on case-insensitive file systems `.GIT/config` is the same file.
 */
export function isSafeRepoPath(p: string): boolean {
  if (p.length === 0 || p.length > 500) return false;
  if (p.startsWith('/') || p.includes('\\') || /[\u0000-\u001f\u007f\u2028\u2029]/.test(p) || /^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && seg.toLowerCase() !== '.git');
}

const RepoPath = z.string().refine(isSafeRepoPath, 'must be a repo-relative path without ".." segments');
const Line = z.number().int().min(1).max(10_000_000);

export const LineRangeSchema = z
  .object({ file: RepoPath, startLine: Line, endLine: Line })
  .strict()
  .refine((r) => r.endLine >= r.startLine, 'endLine must be >= startLine');

/** `basis` is the field specialists are asked for; `reasoning` (older prompts) is accepted and stored under the same name. */
const basisToReasoning = (raw: unknown): unknown => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const { basis, ...rest } = raw as Record<string, unknown>;
  return basis !== undefined && rest.reasoning === undefined ? { ...rest, reasoning: basis } : raw;
};

const FindingObjectSchema = z
  .object({
    file: RepoPath,
    startLine: Line,
    endLine: Line,
    severity: z.enum(SEVERITIES),
    category: z.enum(CATEGORIES),
    reasoning: z.string().trim().min(1).max(4000),
    claim: z.string().trim().min(1).max(1000),
    evidence: z.array(LineRangeSchema).min(1).max(10),
    confidence: z.number().min(0).max(1),
    symbol: z.string().min(1).max(200).optional(),
    fix: z
      .object({ startLine: Line, endLine: Line, replacement: z.string().max(4000) })
      .strict()
      .refine((x) => x.endLine >= x.startLine && x.endLine - x.startLine < 30, 'fix: endLine >= startLine, at most 30 lines')
      .optional(),
  })
  .strict()
  .refine((f) => f.endLine >= f.startLine, 'endLine must be >= startLine');

export const FindingInputSchema = z.preprocess(basisToReasoning, FindingObjectSchema);

export const VerdictInputSchema = z
  .object({
    findingId: z.string().min(1).max(64),
    keep: z.boolean(),
    reason: z.string().trim().min(1).max(2000),
    citation: LineRangeSchema,
    /** 0-100: how likely a real defect the author would fix. Ranks findings; older clients omit it. */
    confidence: z.number().int().min(0).max(100).optional(),
    /** Display only, as in the extension. */
    impact: z.enum(['high', 'medium', 'low']).optional(),
  })
  .strict();

export type LineRange = z.infer<typeof LineRangeSchema>;
export type FindingInput = z.infer<typeof FindingObjectSchema>;
export type VerdictInput = z.infer<typeof VerdictInputSchema>;

export interface Finding extends FindingInput {
  readonly id: string;
  readonly specialist: Category;
  readonly fingerprint: string;
}

export type FindingStatus = 'verified' | 'suspected';

export interface JudgedFinding extends Finding {
  readonly verdict: VerdictInput;
  /** Null until a calibration table exists for this model and category. */
  readonly expectedPrecision: number | null;
  /** verified: survived the verifier and threshold. suspected: refuted or low confidence, shown last. */
  readonly status: FindingStatus;
  readonly suspectedBecause?: string;
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}
