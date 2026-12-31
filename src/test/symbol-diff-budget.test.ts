import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { collectGitSnapshot } from '../git/snapshot.js';
import { estimateTokens } from '../tokens.js';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    shell: false,
    stdio: 'ignore',
  });
}

function withTempGitRepo(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-symdiff-'));
  try {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.name', 'symdiff-test']);
    git(dir, ['config', 'user.email', 'symdiff-test@example.invalid']);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'chore: baseline']);
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('symbol-level compact diff budget prioritization (#5)', () => {
  it('prioritizes signatures and test assertions over alphabetically earlier import churn on tight budgets', () => {
    const importLines = Array.from(
      { length: 18 },
      (_, i) => `import { helper${i} } from './mod${i}.js';`,
    ).join('\n');
    const newImportLines = Array.from(
      { length: 18 },
      (_, i) => `import { renamedHelper${i} } from './lib/mod${i}.js';`,
    ).join('\n');

    const authBase = [
      'export function verifySessionToken(token: string): boolean {',
      '  return token.length > 12;',
      '}',
      '',
      ...Array.from({ length: 8 }, (_, i) => `// unrelated spacer ${i}`),
      'export async function reserveNonce(nonce: string): Promise<boolean> {',
      '  return Boolean(nonce);',
      '}',
    ].join('\n');

    const authNext = [
      'export function verifySessionToken(token: string, ttlMs = 60000): boolean {',
      '  return token.length >= 16 && ttlMs > 0;',
      '}',
      '',
      ...Array.from({ length: 8 }, (_, i) => `// unrelated spacer ${i}`),
      'export async function reserveNonce(nonce: string, ttlMs = 60000): Promise<boolean> {',
      '  return Boolean(nonce) && ttlMs >= 1000;',
      '}',
    ].join('\n');

    const testBase = [
      "import { strict as assert } from 'node:assert';",
      'export function runChecks(): void {',
      '  assert.equal(1 + 1, 2);',
      '}',
    ].join('\n');

    const testNext = [
      "import { strict as assert } from 'node:assert';",
      'export function runChecks(): void {',
      '  assert.equal(verifySessionLength("abcdefghijklmnop"), true);',
      '  expect(verifySessionToken("abcdefghijklmnop")).toBe(true);',
      '}',
      '',
      'function verifySessionLength(v: string): boolean { return v.length >= 16; }',
      'function verifySessionToken(v: string): boolean { return v.length >= 16; }',
    ].join('\n');

    withTempGitRepo(
      {
        'src/a-imports.ts': `${importLines}\n`,
        'src/b-checks.test.ts': `${testBase}\n`,
        'src/z-auth.ts': `${authBase}\n`,
      },
      (repo) => {
        fs.writeFileSync(path.join(repo, 'src/a-imports.ts'), `${newImportLines}\n`, 'utf8');
        fs.writeFileSync(path.join(repo, 'src/b-checks.test.ts'), `${testNext}\n`, 'utf8');
        fs.writeFileSync(path.join(repo, 'src/z-auth.ts'), `${authNext}\n`, 'utf8');

        const generous = collectGitSnapshot(repo, {
          maxDiffTokens: 6000,
          contextLines: 2,
        });
        const fullTokens = estimateTokens(generous.compactDiff);
        assert.ok(fullTokens > 200, `Expected rich baseline diff, got ${fullTokens} tokens`);
        assert.ok(generous.compactDiff.includes('src/a-imports.ts'));
        assert.ok(generous.compactDiff.includes('renamedHelper'));

        // Tight budget (~38% of full diff) cannot fit all three files in full.
        const tightBudget = Math.floor(fullTokens * 0.38);
        const tight = collectGitSnapshot(repo, {
          maxDiffTokens: tightBudget,
          contextLines: 2,
        });

        assert.ok(
          estimateTokens(tight.compactDiff) <= tightBudget,
          `compactDiff exceeded tight budget: ${estimateTokens(tight.compactDiff)} > ${tightBudget}`,
        );
        assert.ok(
          tight.compactDiff.includes('export function verifySessionToken('),
          `Signature missing under tight budget:\n${tight.compactDiff}`,
        );
        assert.ok(
          tight.compactDiff.includes('export async function reserveNonce('),
          `Second signature missing under tight budget:\n${tight.compactDiff}`,
        );
        assert.ok(
          tight.compactDiff.includes('assert.equal(') || tight.compactDiff.includes('expect('),
          `Test assertion missing under tight budget:\n${tight.compactDiff}`,
        );
        // Pure import-only churn should be dropped before signature/assertion hunks.
        assert.ok(
          !tight.compactDiff.includes('renamedHelper17'),
          `Import-only churn hunk crowded out higher-value hunks:\n${tight.compactDiff}`,
        );
      },
    );
  });

  it('keeps signature and assertion lines inside a single oversized hunk by dropping import churn lines', () => {
    const baseImports = Array.from(
      { length: 24 },
      (_, i) => `import { item${i} } from './pkg/item${i}.js';`,
    );
    const nextImports = Array.from(
      { length: 24 },
      (_, i) => `import { renamedItem${i} } from './renamed/item${i}.js';`,
    );

    const base = [
      ...baseImports,
      '',
      'export function computeDigest(input: string): string {',
      '  return input;',
      '}',
    ].join('\n');
    const next = [
      ...nextImports,
      '',
      'export function computeDigest(input: string, rounds = 3): string {',
      '  expect(rounds).toBeGreaterThan(0);',
      '  return input.repeat(rounds);',
      '}',
    ].join('\n');

    withTempGitRepo({ 'src/big.ts': `${base}\n` }, (repo) => {
      fs.writeFileSync(path.join(repo, 'src/big.ts'), `${next}\n`, 'utf8');

      const full = collectGitSnapshot(repo, {
        maxDiffTokens: 5000,
        contextLines: 2,
      });
      const fullTokens = estimateTokens(full.compactDiff);

      // Force hunk-level compaction by giving a budget smaller than the full hunk
      // but large enough to hold the signature + assertion + nearby code lines.
      const tightBudget = Math.max(45, Math.floor(fullTokens * 0.36));
      const tight = collectGitSnapshot(repo, {
        maxDiffTokens: tightBudget,
        contextLines: 2,
      });

      assert.ok(estimateTokens(tight.compactDiff) <= tightBudget);
      assert.ok(
        tight.compactDiff.includes('export function computeDigest('),
        `Signature missing from compacted single hunk:\n${tight.compactDiff}`,
      );
      assert.ok(
        tight.compactDiff.includes('expect(rounds).toBeGreaterThan(0)'),
        `Assertion missing from compacted single hunk:\n${tight.compactDiff}`,
      );
      const remainingImports = (tight.compactDiff.match(/from '\.\/(?:renamed|pkg)\/item/g) ?? []).length;
      assert.ok(
        remainingImports < 20,
        `Expected import churn lines to be dropped, found ${remainingImports}`,
      );
    });
  });

  it('still returns non-empty budget-bounded output when only import/formatting changes exist', () => {
    const baseImports = Array.from(
      { length: 30 },
      (_, i) => `import { m${i} } from './m${i}.js';`,
    ).join('\n');
    const nextImports = Array.from(
      { length: 30 },
      (_, i) => `import { renamedM${i} } from './moved/m${i}.js';`,
    ).join('\n');

    withTempGitRepo({ 'src/only-imports.ts': `${baseImports}\n` }, (repo) => {
      fs.writeFileSync(path.join(repo, 'src/only-imports.ts'), `${nextImports}\n`, 'utf8');
      const tightBudget = 80;
      const tight = collectGitSnapshot(repo, {
        maxDiffTokens: tightBudget,
        contextLines: 2,
      });
      assert.ok(tight.compactDiff.length > 0);
      assert.ok(estimateTokens(tight.compactDiff) <= tightBudget);
    });
  });
});
