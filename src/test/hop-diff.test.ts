import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import type { BatonCapsule, DirtyFileEntry } from '../types.js';
import {
  diffCapsules,
  resolveCapsuleSelector,
} from '../capsule/diff.js';
import { packCapsule } from '../capsule/pack.js';
import { renderDiffView } from '../render/terminal.js';
import { runCli } from '../cli.js';

function withTempDir(prefix: string, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function dirty(
  p: string,
  status = 'M',
  additions = 1,
  deletions = 0,
  staged = false,
): DirtyFileEntry {
  return { path: p, status, staged, additions, deletions };
}

function makeCapsule(
  overrides: Partial<BatonCapsule> & { hopNumber: number },
): BatonCapsule {
  const { hopNumber } = overrides;
  const id = overrides.id ?? `hop-${String(hopNumber).padStart(3, '0')}-deadbeef`;
  return {
    schemaVersion: '1.0',
    id,
    parentId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    fromAgent: 'claude',
    toAgent: 'codex',
    goal: 'Ship relay diff command',
    nextStep: 'Write tests',
    verifyCommand: 'npm test',
    facts: [],
    decisions: [],
    deadEnds: [],
    todos: [],
    projectInvariants: [],
    transcriptHighlights: [],
    git: {
      isGitRepo: false,
      branch: 'main',
      headSha: 'abc1234',
      headFullSha: 'a'.repeat(40),
      headSubject: 'init',
      dirtyFiles: [],
      recentCommits: [],
      diffSummary: '',
      compactDiff: '',
    },
    metrics: {
      tokenBudget: 1200,
      rawInputTokens: 100,
      capsuleTokens: 100,
      compressionPercent: 0,
      secretsRedacted: 0,
      redactedCategories: [],
      filesTouched: 0,
      deadEndsPreserved: 0,
    },
    checksum: 'test-checksum',
    ...overrides,
  };
}

async function runCliCaptured(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    stdout: (s) => {
      stdout += `${s}\n`;
    },
    stderr: (s) => {
      stderr += `${s}\n`;
    },
  });
  return { code, stdout, stderr };
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-diff-git-'));
  execFileSync('git', ['init', '-b', 'main'], {
    cwd: dir,
    shell: false,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'diff-bot'], {
    cwd: dir,
    shell: false,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.email', 'diff-bot@example.invalid'], {
    cwd: dir,
    shell: false,
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(dir, 'base.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, shell: false, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init: base commit'], {
    cwd: dir,
    shell: false,
    stdio: 'ignore',
  });
  return dir;
}

describe('diffCapsules: pure capsule-to-capsule comparison', () => {
  it('computes added/removed facts, decisions, dead-ends, and todos', () => {
    const before = makeCapsule({
      hopNumber: 1,
      facts: ['shared fact', 'fact only in A'],
      decisions: ['keep A decision'],
      deadEnds: ['avoid regex parser'],
      todos: ['todo done in B'],
    });
    const after = makeCapsule({
      hopNumber: 2,
      facts: ['shared fact', 'fact only in B'],
      decisions: ['keep A decision', 'decision B'],
      deadEnds: ['avoid regex parser'],
      todos: [],
      nextStep: 'Verify parser fix',
    });

    const result = diffCapsules(before, after);
    assert.deepEqual(result.facts, {
      added: ['fact only in B'],
      removed: ['fact only in A'],
    });
    assert.deepEqual(result.decisions, {
      added: ['decision B'],
      removed: [],
    });
    assert.deepEqual(result.deadEnds, { added: [], removed: [] });
    assert.deepEqual(result.todos, { added: [], removed: ['todo done in B'] });
    assert.equal(result.goalChange, null);
    assert.deepEqual(result.nextStepChange, {
      before: 'Write tests',
      after: 'Verify parser fix',
    });
    assert.equal(result.hasChanges, true);
    assert.match(result.summary, /Hop #1 -> Hop #2/);
  });

  it('reports hasChanges=false for identical hop content', () => {
    const a = makeCapsule({ hopNumber: 3, facts: ['same'] });
    const b = makeCapsule({
      hopNumber: 4,
      id: 'hop-004-cafebabe',
      facts: ['same'],
    });
    const result = diffCapsules(a, b);
    assert.equal(result.hasChanges, false);
    assert.equal(
      result.summary,
      'No changes between Hop #3 and Hop #4.',
    );
    const view = renderDiffView(result, { color: false });
    assert.ok(view.includes('No changes between Hop #3 and Hop #4.'));
    assert.ok(!view.includes('\x1b['));
  });

  it('classifies touched files like git drift and ignores internal .baton paths', () => {
    const before = makeCapsule({
      hopNumber: 1,
      git: {
        isGitRepo: true,
        branch: 'main',
        headSha: 'abc1234',
        headFullSha: 'a'.repeat(40),
        headSubject: 'init',
        dirtyFiles: [
          dirty('unchanged.ts', 'M', 2, 1),
          dirty('cleaned.ts', 'A', 4, 0),
          dirty('status.ts', '??', 0, 0),
          dirty('stats.ts', 'M', 1, 0),
          dirty('.baton/latest.json', '??', 0, 0),
        ],
        recentCommits: [{ sha: 'abc1234', subject: 'init' }],
        diffSummary: '',
        compactDiff: '',
      },
    });
    const after = makeCapsule({
      hopNumber: 2,
      git: {
        isGitRepo: true,
        branch: 'feat/diff',
        headSha: 'def5678',
        headFullSha: 'b'.repeat(40),
        headSubject: 'second',
        dirtyFiles: [
          dirty('unchanged.ts', 'M', 2, 1),
          dirty('status.ts', 'A', 5, 0, true),
          dirty('stats.ts', 'M', 9, 2),
          dirty('new.ts', '??', 3, 0),
          dirty('.baton/runs/hop.json', '??', 0, 0),
        ],
        recentCommits: [
          { sha: 'def5678', subject: 'feat: second commit' },
          { sha: 'abc1234', subject: 'init' },
        ],
        diffSummary: '',
        compactDiff: '',
      },
    });

    const result = diffCapsules(before, after);
    assert.equal(result.git.branchChanged, true);
    assert.equal(result.git.headChanged, true);
    assert.deepEqual(
      result.touchedFiles.map((f) => [f.path, f.change]),
      [
        ['cleaned.ts', 'cleaned'],
        ['new.ts', 'added_dirty'],
        ['stats.ts', 'stats_changed'],
        ['status.ts', 'status_changed'],
      ],
    );
    assert.deepEqual(result.commitsAdded, [
      { sha: 'def5678', subject: 'feat: second commit' },
    ]);
  });

  it('never introduces unredacted secrets from raw snapshots', () => {
    const secret = ['gh', 'p_', 'DiffSyntheticToken1234567890abcdef'].join('');
    // Capsule arrays are already scrubbed on pack; ensure diff never runs live git
    // and returns only values present in the two snapshot capsules.
    const before = makeCapsule({ hopNumber: 1, facts: ['clean'] });
    const after = makeCapsule({ hopNumber: 2, facts: [`redacted ${secret}`] });
    const result = diffCapsules(before, after);
    assert.deepEqual(result.facts.added, [`redacted ${secret}`]);
  });
});

describe('resolveCapsuleSelector and `agent-baton diff` CLI', () => {
  it('diffs consecutive hops by hop number and by capsule ID', async () => {
    await (async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-diff-cli-'));
      try {
        const hop1 = packCapsule({
          cwd: tmp,
          facts: ['baseline fact'],
          decisions: ['use SHA-256 checksums'],
          deadEnds: ['never auto-run verifyCommand'],
        });
        const hop2 = packCapsule({
          cwd: tmp,
          facts: ['baseline fact', 'diff uses pure snapshot reads'],
          decisions: ['use SHA-256 checksums', 'compare dirtyFiles by path'],
          deadEnds: [],
          todos: ['write CLI docs'],
        });

        assert.equal(hop1.hopNumber, 1);
        assert.equal(hop2.hopNumber, 2);
        assert.equal(resolveCapsuleSelector(tmp, '2').id, hop2.id);
        assert.equal(resolveCapsuleSelector(tmp, hop1.id).id, hop1.id);

        const byNumber = await runCliCaptured([
          'diff',
          '1',
          '2',
          '--cwd',
          tmp,
          '--json',
        ]);
        assert.equal(byNumber.code, 0, byNumber.stderr);
        const parsed = JSON.parse(byNumber.stdout) as ReturnType<
          typeof diffCapsules
        >;
        assert.equal(parsed.from.id, hop1.id);
        assert.equal(parsed.to.id, hop2.id);
        assert.deepEqual(parsed.facts.added, [
          'diff uses pure snapshot reads',
        ]);
        assert.deepEqual(parsed.deadEnds.removed, [
          'never auto-run verifyCommand',
        ]);
        assert.deepEqual(parsed.todos.added, ['write CLI docs']);

        const byIdText = await runCliCaptured([
          'diff',
          hop1.id,
          hop2.id,
          '--cwd',
          tmp,
        ]);
        assert.equal(byIdText.code, 0, byIdText.stderr);
        assert.ok(byIdText.stdout.includes('BATON DIFF'));
        assert.ok(byIdText.stdout.includes('diff uses pure snapshot reads'));
        assert.ok(byIdText.stdout.includes('Dead-Ends:'));

        const help = await runCliCaptured(['--help']);
        assert.equal(help.code, 0);
        assert.ok(help.stdout.includes('diff <hopA> <hopB>'));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })();
  });

  it('returns clear exit-1 errors for missing args, unknown hops, and traversal IDs', async () => {
    await withTempDirAsync('baton-diff-err-', async (tmp) => {
      packCapsule({ cwd: tmp, facts: ['f1'] });

      const missingArg = await runCliCaptured([
        'diff',
        '1',
        '--cwd',
        tmp,
      ]);
      assert.equal(missingArg.code, 1);
      assert.ok(missingArg.stderr.includes('Usage: agent-baton diff <hopA> <hopB>'));

      const unknownHop = await runCliCaptured([
        'diff',
        '1',
        '99',
        '--cwd',
        tmp,
        '--json',
      ]);
      assert.equal(unknownHop.code, 1);
      const errPayload = JSON.parse(unknownHop.stderr) as {
        ok: boolean;
        error: string;
      };
      assert.equal(errPayload.ok, false);
      assert.ok(errPayload.error.includes('Available hops: #1'));

      const traversal = await runCliCaptured([
        'diff',
        '..%2Fescape',
        '1',
        '--cwd',
        tmp,
      ]);
      assert.equal(traversal.code, 1);

      const dotTraversal = await runCliCaptured([
        'diff',
        '1',
        '../../outside',
        '--cwd',
        tmp,
      ]);
      assert.equal(dotTraversal.code, 1);
      assert.ok(dotTraversal.stderr.includes('Error:'));
    });
  });

  it('captures real git dirty-file and commit changes between two packs', async () => {
    const repo = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo, 'base.ts'), 'export const v = 2;\n', 'utf8');
      const hop1 = packCapsule({
        cwd: repo,
        facts: ['v bumped to 2'],
      });

      execFileSync('git', ['add', 'base.ts'], {
        cwd: repo,
        shell: false,
        stdio: 'ignore',
      });
      execFileSync('git', ['commit', '-m', 'feat: bump base version'], {
        cwd: repo,
        shell: false,
        stdio: 'ignore',
      });
      fs.writeFileSync(path.join(repo, 'extra.ts'), 'export const extra = true;\n', 'utf8');

      const hop2 = packCapsule({
        cwd: repo,
        facts: ['v bumped to 2', 'extra.ts added'],
      });

      const result = diffCapsules(hop1, hop2);
      assert.equal(result.git.headChanged, true);
      assert.ok(
        result.commitsAdded.some(
          (c) => c.subject === 'feat: bump base version',
        ),
      );
      assert.deepEqual(
        result.touchedFiles.map((f) => [f.path, f.change]),
        [
          ['base.ts', 'cleaned'],
          ['extra.ts', 'added_dirty'],
        ],
      );

      const view = renderDiffView(result, { color: false });
      assert.ok(view.includes('New Commits: 1'));
      assert.ok(view.includes('feat: bump base version'));
      assert.ok(view.includes('extra.ts'));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

async function withTempDirAsync(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
