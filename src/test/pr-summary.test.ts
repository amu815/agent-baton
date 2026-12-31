import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatPrSummaryMarkdown } from '../capsule/pr-summary.js';
import { getDemoRelayChain } from '../demo/fixtures.js';

const CLI_PATH = fileURLToPath(new URL('../cli.js', import.meta.url));

function runCliProcess(
  args: string[],
  cwd: string,
): { stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      shell: false,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', status: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
      status: e.status ?? 1,
    };
  }
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-pr-summary-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('pr-summary: multi-hop GitHub PR description generator', () => {
  it('summarizes goal, deduplicated decisions, dead-ends, and verify commands across hops', () => {
    const chain = getDemoRelayChain();
    const md = formatPrSummaryMarkdown([...chain].reverse());

    assert.ok(md.startsWith('## Summary\n'));
    assert.equal(countOccurrences(md, chain[0]!.goal), 1);

    // Decisions repeated across hops must appear only once
    for (const decision of chain[1]!.decisions) {
      assert.equal(
        countOccurrences(md, decision),
        1,
        `Decision should be deduplicated: ${decision}`,
      );
    }

    // Dead-ends carried forward by later hops must appear only once
    for (const deadEnd of chain[0]!.deadEnds) {
      assert.equal(
        countOccurrences(md, deadEnd),
        1,
        `Dead-end should be deduplicated: ${deadEnd}`,
      );
    }

    // Unique verify commands collected in first-seen hop order
    assert.ok(
      md.includes(
        'npm test -- src/test/webhooks-concurrency.test.ts\nnpm run typecheck && npm test',
      ),
    );

    assert.ok(md.includes('## Relay Chain'));
    assert.ok(md.includes('Hop #1: `claude -> codex`'));
    assert.ok(md.includes('Hop #3: `antigravity -> claude`'));
    assert.ok(md.includes('`fix/webhook-hmac-race`'));
  });

  it('redacts hand-edited secrets and handles capsules without verify commands', () => {
    const chain = getDemoRelayChain();
    const syntheticToken = [
      'gh',
      'p_',
      'PrSummarySecretToken1234567890abcdef',
    ].join('');

    const custom = chain.map((c) => ({
      ...c,
      decisions: [`Guard token ${syntheticToken} in env`],
      verifyCommand: null,
    }));

    const md = formatPrSummaryMarkdown(custom);
    assert.ok(!md.includes(syntheticToken));
    assert.ok(md.includes('[REDACTED:GITHUB_TOKEN]'));
    assert.ok(md.includes('_No verification commands recorded'));
  });

  it('throws on empty capsule list and errors cleanly via CLI when .baton/runs/ is missing', () => {
    assert.throws(() => formatPrSummaryMarkdown([]), /At least one capsule/);

    withTempDir((dir) => {
      const res = runCliProcess(['pr-summary'], dir);
      assert.equal(res.status, 1);
      assert.ok(res.stderr.includes('.baton/runs/'));
    });
  });

  it('CLI builds pr-summary from saved .baton/runs/ with --out and --json', () => {
    withTempDir((dir) => {
      execFileSync('git', ['init', '-b', 'feat/pr-summary-test'], {
        cwd: dir,
        shell: false,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.name', 'test-bot'], {
        cwd: dir,
        shell: false,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], {
        cwd: dir,
        shell: false,
        stdio: 'ignore',
      });
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dir, shell: false, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'feat: base'], {
        cwd: dir,
        shell: false,
        stdio: 'ignore',
      });

      const pack1 = runCliProcess(
        [
          'pack',
          '--from',
          'claude',
          '--to',
          'codex',
          '--goal',
          'Ship PR summary mode',
          '--decision',
          'Read all capsules from .baton/runs/',
          '--dead-end',
          'Do not read only latest.json',
          '--verify',
          'npm run typecheck',
        ],
        dir,
      );
      assert.equal(pack1.status, 0);

      const pack2 = runCliProcess(
        [
          'pack',
          '--from',
          'codex',
          '--to',
          'antigravity',
          '--decision',
          'Read all capsules from .baton/runs/',
          '--decision',
          'Deduplicate carried-forward entries',
          '--verify',
          'npm test',
        ],
        dir,
      );
      assert.equal(pack2.status, 0);

      const outRel = path.join('out', 'pr-body.md');
      const res = runCliProcess(['pr-summary', '--out', outRel, '--json'], dir);
      assert.equal(res.status, 0);

      const parsed = JSON.parse(res.stdout) as {
        count: number;
        markdown: string;
        markdownPath: string;
      };
      assert.equal(parsed.count, 2);
      assert.equal(fs.readFileSync(parsed.markdownPath, 'utf8'), parsed.markdown);

      assert.ok(parsed.markdown.includes('Ship PR summary mode'));
      assert.equal(
        countOccurrences(
          parsed.markdown,
          '- Read all capsules from .baton/runs/',
        ),
        1,
      );
      assert.ok(
        parsed.markdown.includes('- Deduplicate carried-forward entries'),
      );
      assert.ok(
        parsed.markdown.includes('- Do not read only latest.json'),
      );
      assert.ok(
        parsed.markdown.includes('npm run typecheck\nnpm test'),
      );

      // Default mode prints raw Markdown directly to stdout
      const plain = runCliProcess(['pr-summary'], dir);
      assert.equal(plain.status, 0);
      assert.ok(plain.stdout.startsWith('## Summary'));
    });
  });
});
