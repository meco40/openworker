import path from 'node:path';
import { defineConfig } from 'vitest/config';

const coreCoverage = 'src/{shared,lib,services}/**';
const creatorCoverage = 'src/modules/creator/**/*.{ts,tsx}';
const minimumCoverage = { lines: 70, functions: 70, branches: 70, statements: 70 };

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    globalSetup: ['tests/setup/test-artifacts.global-setup.ts'],
    setupFiles: ['tests/setup/test-artifacts.setup.ts'],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: {
          name: 'components',
          environment: 'jsdom',
          setupFiles: ['tests/setup/component-testing.setup.ts'],
          include: ['tests/unit/components/**/*.test.{ts,tsx}'],
        },
      },
      {
        extends: true,
        test: {
          name: 'unit-fast',
          isolate: false,
          include: ['tests/unit/**/*.test.ts'],
          exclude: [
            'tests/unit/scripts/cleanup-test-artifacts.test.ts',
            'tests/unit/components/**/*.test.{ts,tsx}',
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'unit-isolated',
          isolate: true,
          include: ['tests/unit/scripts/cleanup-test-artifacts.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'core-isolated',
          isolate: true,
          include: ['tests/**/*.test.ts'],
          exclude: [
            'tests/unit/**/*.test.ts',
            'tests/e2e/**/*.e2e.test.ts',
            'tests/unit/components/**/*.test.{ts,tsx}',
          ],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',
      include: [coreCoverage, creatorCoverage],
      exclude: [
        '.next/**',
        'coverage/**',
        'node_modules/**',
        'tests/**',
        '**/*.test.{ts,tsx}',
        '**/*.spec.{ts,tsx}',
        'demo/**',
        'backups/**',
        'workspaces/**',
        '.worktrees/**',
        '.tmp/**',
        '.tmp_merge/**',
        'dist/**',
        'public/**',
        'src/modules/master/vendor/**',
        'src/{shared,lib,services}/**/components/**',
        'src/skills/hooks/**',
        'src/lib/db/**',
        'src/lib/debug.ts',
        'src/shared/normalizeArgs.ts',
      ],
      thresholds: {
        [coreCoverage]: minimumCoverage,
        [creatorCoverage]: minimumCoverage,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
});
