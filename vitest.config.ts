import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (path: string): string => fileURLToPath(new URL(`./packages/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Sources, not built output, so tests never run against a stale build.
    alias: [
      { find: '@repospector/core', replacement: src('core/src/index.ts') },
      { find: '@repospector/pipeline', replacement: src('pipeline/src/index.ts') },
      { find: /^@repospector\/providers\/(.+)$/, replacement: src('providers/src/$1.ts') },
      { find: '@repospector/providers', replacement: src('providers/src/index.ts') },
      { find: '@repospector/extension/repo-context', replacement: src('extension/src/pipeline/repo-context.ts') },
    ],
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // 60 s, not 20: git-heavy tests spawn many processes, and endpoint antivirus scanning on the
    // dev machine made them exceed 20 s under load (6 timeouts in one run, no logic failures).
    testTimeout: 60_000,
  },
});
