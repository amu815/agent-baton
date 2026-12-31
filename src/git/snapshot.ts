import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  BatonCapsule,
  CommitEntry,
  DirtyFileEntry,
  DriftCheckResult,
  DriftFileChange,
  GitSnapshot,
} from '../types.js';
import { estimateTokens, trimToTokenBudget } from '../tokens.js';
import { redactSensitiveText } from '../redact/secrets.js';
import { computeCapsuleChecksum } from '../store/storage.js';

export interface CollectGitSnapshotOptions {
  maxDiffTokens?: number;
  contextLines?: number;
}

const SKIP_BASENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
]);

const SKIP_EXTENSIONS = [
  '.min.js',
  '.min.css',
  '.map',
  '.snap',
  '.lock',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.wasm',
  '.pyc',
];

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

export function isInternalBatonPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized === '.baton' || normalized.startsWith('.baton/');
}

export function shouldSkipDiffFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    isInternalBatonPath(normalized) ||
    normalized.startsWith('dist/') ||
    normalized.startsWith('node_modules/')
  ) {
    return true;
  }
  const base = path.posix.basename(normalized);
  if (SKIP_BASENAMES.has(base)) {
    return true;
  }
  const lower = normalized.toLowerCase();
  return SKIP_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function parsePorcelainStatus(rawOutput: string): Array<{
  path: string;
  status: string;
  staged: boolean;
}> {
  const entries: Array<{ path: string; status: string; staged: boolean }> = [];
  const lines = rawOutput.replace(/\r\n/g, '\n').split('\n');

  for (const line of lines) {
    if (line.length < 4) {
      continue;
    }
    const xy = line.slice(0, 2);
    let targetPath = line.slice(3);
    if (
      (xy.includes('R') || xy.includes('C')) &&
      targetPath.includes(' -> ')
    ) {
      const parts = targetPath.split(' -> ');
      targetPath = parts[parts.length - 1] ?? targetPath;
    }
    const cleanPath = unquoteGitPath(targetPath);
    if (!cleanPath || isInternalBatonPath(cleanPath)) {
      continue;
    }
    const status = xy.trim() || 'M';
    const staged = xy[0] !== ' ' && xy[0] !== '?';
    entries.push({ path: cleanPath, status, staged });
  }

  return entries;
}

function parseNumstat(
  rawNumstat: string | null,
): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  if (!rawNumstat) {
    return stats;
  }

  for (const line of rawNumstat.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const parts = line.split('\t');
    const addRaw = parts[0];
    const delRaw = parts[1];
    let filePath = parts[2];
    if (addRaw === undefined || delRaw === undefined || !filePath) {
      continue;
    }
    // Handle rename syntax like src/{old.ts => new.ts} or old => new
    if (filePath.includes('=>')) {
      filePath = filePath
        .replace(/\{[^}]*=>\s*([^}]+)\}/g, '$1')
        .replace(/^.*=>\s*/, '')
        .trim();
    }
    filePath = unquoteGitPath(filePath);
    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0;
    const prev = stats.get(filePath);
    stats.set(filePath, {
      additions: (prev?.additions ?? 0) + additions,
      deletions: (prev?.deletions ?? 0) + deletions,
    });
  }

  return stats;
}

function countUntrackedLines(cwd: string, relPath: string): number {
  if (shouldSkipDiffFile(relPath)) {
    return 0;
  }
  try {
    const rootDir = path.resolve(cwd);
    const full = path.resolve(rootDir, relPath);
    if (!full.startsWith(rootDir + path.sep)) {
      return 0;
    }
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > 65536) {
      return 0;
    }
    const content = fs.readFileSync(full, 'utf8');
    if (content.includes('\0')) {
      return 0;
    }
    if (!content) {
      return 0;
    }
    const lines = content.split('\n');
    return content.endsWith('\n') ? lines.length - 1 : lines.length;
  } catch {
    return 0;
  }
}

interface DiffHunk {
  header: string;
  lines: string[];
}

interface DiffFileSection {
  headerLines: string[];
  hunks: DiffHunk[];
}

const SIGNATURE_LINE_RE =
  /(?:\b(?:async\s+)?function\s+[A-Za-z_$][\w$]*|\b(?:export\s+)?(?:abstract\s+)?class\s+[A-Za-z_$][\w$]*|\binterface\s+[A-Za-z_$][\w$]*|\btype\s+[A-Za-z_$][\w$]*\s*=|\b(?:export\s+)?(?:const|let)\s+[A-Za-z_$][\w$]*\s*(?::[^=\n]{1,60})?=\s*(?:async\s*)?(?:\(|function\b)|^\s*(?:async\s+)?def\s+[A-Za-z_]\w*|^\s*class\s+[A-Za-z_]\w*|^\s*func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*|^\s*(?:pub\s+(?:crate\s+)?)?(?:async\s+)?fn\s+[A-Za-z_]\w*|^\s*(?:public|private|protected)\s+(?:static\s+)?[A-Za-z_$][\w<>\[\],?\s]{1,50}\s+[A-Za-z_$][\w$]*\s*\(|\b(?:app|router|server)\.(?:get|post|put|patch|delete|use|all|route)\s*\(|@(?:Get|Post|Put|Patch|Delete|RequestMapping|Route)\b)/;

const ASSERTION_LINE_RE =
  /(?:\bexpect\s*\(|\bassert(?:Equal|DeepEqual|StrictEqual|deepStrictEqual|strictEqual|NotEqual|ok|True|False|That)\s*\(|\bassert\s*\(|\bself\.assert\w*\s*\(|\b(?:t|assert)\.(?:is|deepEqual|equal|strictEqual|ok|true|truthy)\s*\(|\b(?:require|squirrel)\.(?:NoError|Equal|True|Contains)\s*\(|\.(?:toBe|toEqual|toStrictEqual|toThrow|toContain)\b)/;

function isChangedDiffLine(line: string): boolean {
  if (!line.startsWith('+') && !line.startsWith('-')) {
    return false;
  }
  return !line.startsWith('+++') && !line.startsWith('---');
}

function isImportOnlyContent(content: string): boolean {
  const trimmed = content.trim();
  return (
    /^(?:import\b|from\s+\S+\s+import\b|#include\b)/.test(trimmed) ||
    /^(?:export\s+\{[^}]*\}\s+from\b|const\s+\w+\s*=\s*require\s*\()/.test(
      trimmed,
    )
  );
}

/**
 * Scores a hunk line for budget retention. Higher is more valuable when
 * compact diff hunks must be squeezed under a tight token budget:
 *   4 = function/class/route signature change
 *   3 = test assertion change
 *   2 = other code change (non-import, non-formatting)
 *   1 = surrounding context line
 *   0 = import-only or whitespace/formatting churn
 */
function lineRetentionPriority(
  line: string,
  addedNorm: Set<string>,
  removedNorm: Set<string>,
): number {
  if (!isChangedDiffLine(line)) {
    return 1;
  }
  const content = line.slice(1);
  const norm = content.replace(/\s+/g, '');
  if (
    norm &&
    (line.startsWith('+')
      ? removedNorm.has(norm)
      : addedNorm.has(norm))
  ) {
    return 0;
  }
  if (isImportOnlyContent(content)) {
    return 0;
  }
  if (SIGNATURE_LINE_RE.test(content)) {
    return 4;
  }
  if (ASSERTION_LINE_RE.test(content)) {
    return 3;
  }
  return 2;
}

function parseDiffSections(scrubbedDiff: string): DiffFileSection[] {
  const blocks = scrubbedDiff.split(/^diff --git /m);
  const sections: DiffFileSection[] = [];

  for (const block of blocks) {
    if (!block.trim()) {
      continue;
    }
    const blockLines = block.split('\n');
    const header = blockLines[0] ?? '';
    const bMatch = /\sb\/(.+)$/.exec(header);
    const targetFile = bMatch?.[1] ? unquoteGitPath(bMatch[1]) : '';
    if (targetFile && shouldSkipDiffFile(targetFile)) {
      continue;
    }

    const section: DiffFileSection = {
      headerLines: [`diff --git ${header}`],
      hunks: [],
    };
    let currentHunk: DiffHunk | null = null;

    for (let i = 1; i < blockLines.length; i += 1) {
      const line = blockLines[i];
      if (line === undefined) {
        continue;
      }
      if (
        line.startsWith('index ') ||
        line.startsWith('old mode ') ||
        line.startsWith('new mode ')
      ) {
        continue;
      }
      if (line.startsWith('@@')) {
        currentHunk = { header: line, lines: [] };
        section.hunks.push(currentHunk);
      } else if (currentHunk) {
        currentHunk.lines.push(line);
      } else {
        section.headerLines.push(line);
      }
    }

    while (
      section.hunks.length > 0 &&
      (section.hunks[section.hunks.length - 1]?.lines.length ?? 0) === 0
    ) {
      section.hunks.pop();
    }
    sections.push(section);
  }

  return sections;
}

function hunkPriorityScore(hunk: DiffHunk): number {
  const addedNorm = new Set<string>();
  const removedNorm = new Set<string>();
  for (const l of hunk.lines) {
    if (l.startsWith('+') && !l.startsWith('+++')) {
      addedNorm.add(l.slice(1).replace(/\s+/g, ''));
    } else if (l.startsWith('-') && !l.startsWith('---')) {
      removedNorm.add(l.slice(1).replace(/\s+/g, ''));
    }
  }

  let score = 0;
  for (const l of hunk.lines) {
    if (!isChangedDiffLine(l)) {
      continue;
    }
    const p = lineRetentionPriority(l, addedNorm, removedNorm);
    if (p === 4) score += 6;
    else if (p === 3) score += 4;
    else if (p === 2) score += 1;
  }
  return score;
}

/**
 * Squeezes an oversized hunk by dropping lowest-priority lines first (imports
 * and formatting churn, then distant context), keeping signature/assertion and
 * other code-change lines plus adjacent context.
 */
function compactHunkLines(hunk: DiffHunk, maxTokens: number): string[] {
  const addedNorm = new Set<string>();
  const removedNorm = new Set<string>();
  for (const l of hunk.lines) {
    if (l.startsWith('+') && !l.startsWith('+++')) {
      addedNorm.add(l.slice(1).replace(/\s+/g, ''));
    } else if (l.startsWith('-') && !l.startsWith('---')) {
      removedNorm.add(l.slice(1).replace(/\s+/g, ''));
    }
  }

  const priorities = hunk.lines.map((l) =>
    lineRetentionPriority(l, addedNorm, removedNorm),
  );
  const keep = new Set<number>();
  for (let i = 0; i < priorities.length; i += 1) {
    if ((priorities[i] ?? 0) >= 2) {
      keep.add(i);
    }
  }

  if (keep.size === 0) {
    return [];
  }

  const buildText = (indices: Set<number>): string =>
    hunk.lines
      .filter((_, idx) => indices.has(idx))
      .join('\n');

  const fits = (indices: Set<number>): boolean =>
    estimateTokens(buildText(indices)) <= maxTokens;

  // Add adjacent context lines (priority 1) next to kept code-change lines first.
  for (const idx of Array.from(keep)) {
    for (const neighbor of [idx - 1, idx + 1]) {
      if (
        neighbor >= 0 &&
        neighbor < priorities.length &&
        !keep.has(neighbor) &&
        (priorities[neighbor] ?? 0) === 1
      ) {
        keep.add(neighbor);
        if (!fits(keep)) {
          keep.delete(neighbor);
        }
      }
    }
  }

  // Fill remaining budget with omitted priority-0 lines in priority order.
  const omittedByPriority = priorities
    .map((p, idx) => ({ p, idx }))
    .filter((x) => !keep.has(x.idx))
    .sort((a, b) => b.p - a.p || a.idx - b.idx);

  for (const item of omittedByPriority) {
    keep.add(item.idx);
    if (!fits(keep)) {
      keep.delete(item.idx);
    }
  }

  const ordered = hunk.lines.filter((_, idx) => keep.has(idx));
  return trimToTokenBudget(ordered.join('\n'), maxTokens, {
    preserveCodeFenceClosure: false,
  }).split('\n');
}

function prioritizeCompactDiffSections(
  sections: DiffFileSection[],
  maxDiffTokens: number,
): string {
  const renderSelection = (
    keepHunks: Map<number, Map<number, string[]>>,
  ): string => {
    const out: string[] = [];
    for (let fi = 0; fi < sections.length; fi += 1) {
      const selected = keepHunks.get(fi);
      const sec = sections[fi];
      if (!sec || !selected || selected.size === 0) {
        continue;
      }
      out.push(sec.headerLines.join('\n').trimEnd());
      for (let hi = 0; hi < sec.hunks.length; hi += 1) {
        const lines = selected.get(hi);
        if (lines) {
          out.push(sec.hunks[hi]?.header ?? '');
          out.push(lines.join('\n'));
        }
      }
    }
    return out.filter((s) => s.length > 0).join('\n').trim();
  };

  interface HunkCandidate {
    fi: number;
    hi: number;
    hunk: DiffHunk;
    score: number;
    cost: number;
  }

  const candidates: HunkCandidate[] = [];
  for (let fi = 0; fi < sections.length; fi += 1) {
    const sec = sections[fi];
    if (!sec) {
      continue;
    }
    for (let hi = 0; hi < sec.hunks.length; hi += 1) {
      const hunk = sec.hunks[hi];
      if (!hunk) {
        continue;
      }
      const body = `${hunk.header}\n${hunk.lines.join('\n')}`;
      candidates.push({
        fi,
        hi,
        hunk,
        score: hunkPriorityScore(hunk),
        cost: estimateTokens(`\n${body}`),
      });
    }
  }

  // Leave ~8% margin so the final assembly does not need a hard mid-line cut.
  const effectiveBudget = Math.max(16, Math.floor(maxDiffTokens * 0.92));
  const keepHunks = new Map<number, Map<number, string[]>>();
  const usedFiles = new Set<number>();
  let usedTokens = 0;

  const orderedByPriority = candidates
    .map((c, idx) => ({ c, idx }))
    .sort((a, b) => b.c.score - a.c.score || a.idx - b.idx)
    .map((x) => x.c);

  for (const cand of orderedByPriority) {
    const fileExtra = usedFiles.has(cand.fi)
      ? 0
      : estimateTokens(`\n${sections[cand.fi]?.headerLines.join('\n') ?? ''}`) + 2;
    const remaining = effectiveBudget - usedTokens - fileExtra;

    if (cand.score > 0 && cand.cost <= remaining) {
      if (!keepHunks.has(cand.fi)) {
        keepHunks.set(cand.fi, new Map());
      }
      keepHunks.get(cand.fi)?.set(cand.hi, cand.hunk.lines);
      usedFiles.add(cand.fi);
      usedTokens += cand.cost + fileExtra;
      continue;
    }

    if (remaining >= 12 && cand.score > 0) {
      const compacted = compactHunkLines(cand.hunk, remaining);
      const compactCost = estimateTokens(
        `\n${compacted.join('\n')}`,
      );
      if (
        compacted.length > 0 &&
        compactCost <= remaining &&
        compacted.some((l) => isChangedDiffLine(l))
      ) {
        if (!keepHunks.has(cand.fi)) {
          keepHunks.set(cand.fi, new Map());
        }
        keepHunks.get(cand.fi)?.set(cand.hi, compacted);
        usedFiles.add(cand.fi);
        usedTokens += compactCost + fileExtra;
      }
    }
  }

  const result = renderSelection(keepHunks);
  if (!result) {
    return '';
  }
  return trimToTokenBudget(result, maxDiffTokens, {
    preserveCodeFenceClosure: false,
  });
}

function buildCompactDiff(
  rawDiff: string | null,
  maxDiffTokens: number,
): string {
  if (!rawDiff || maxDiffTokens <= 0) {
    return '';
  }

  const normalized = rawDiff.replace(/\r\n/g, '\n');
  const sections = parseDiffSections(
    redactSensitiveText(normalized).text,
  );
  if (sections.length === 0) {
    return '';
  }

  const renderFull = (): string => {
    const chunks = sections.map((sec) => {
      const parts = [sec.headerLines.join('\n').trimEnd()];
      for (const h of sec.hunks) {
        parts.push(h.header);
        parts.push(h.lines.join('\n'));
      }
      return parts.filter((p) => p.length > 0).join('\n');
    });
    return chunks.join('\n\n').trim();
  };

  const full = renderFull();
  if (!full) {
    return '';
  }

  // Preserve exact full diff order/content whenever it already fits budget.
  if (estimateTokens(full) <= maxDiffTokens) {
    return full;
  }

  const prioritized = prioritizeCompactDiffSections(sections, maxDiffTokens);
  if (prioritized) {
    return prioritized;
  }
  return trimToTokenBudget(full, maxDiffTokens, {
    preserveCodeFenceClosure: false,
  });
}

export function collectGitSnapshot(
  cwd: string,
  opts?: CollectGitSnapshotOptions,
): GitSnapshot {
  const inside = runGit(cwd, ['rev-parse', '--is-inside-work-tree'])?.trim();
  if (inside !== 'true') {
    return {
      isGitRepo: false,
      branch: 'none',
      headSha: 'none',
      headSubject: '',
      dirtyFiles: [],
      recentCommits: [],
      diffSummary: 'not a git repository',
      compactDiff: '',
    };
  }

  const maxDiffTokens = opts?.maxDiffTokens ?? 600;
  const contextLines = Math.max(0, Math.min(5, opts?.contextLines ?? 2));

  const symbolicBranch = runGit(cwd, [
    'symbolic-ref',
    '--quiet',
    '--short',
    'HEAD',
  ])?.trim();
  const abbrevBranch = runGit(cwd, [
    'rev-parse',
    '--abbrev-ref',
    'HEAD',
  ])?.trim();
  const branch =
    symbolicBranch ||
    (abbrevBranch && abbrevBranch !== 'HEAD' ? abbrevBranch : 'detached');

  const headFullSha =
    runGit(cwd, ['rev-parse', '--verify', 'HEAD'])?.trim() ?? undefined;
  const headSha = headFullSha
    ? (runGit(cwd, ['rev-parse', '--short=7', 'HEAD'])?.trim() ??
      headFullSha.slice(0, 7))
    : 'unborn';
  const rawHeadSubject = headFullSha
    ? (runGit(cwd, ['log', '-1', '--format=%s'])?.trim() ?? '')
    : '';
  const headSubject = redactSensitiveText(rawHeadSubject).text;

  const porcelain =
    runGit(cwd, ['status', '--porcelain=v1', '-uall']) ?? '';
  const parsedStatus = parsePorcelainStatus(porcelain);

  let numstatMap: Map<string, { additions: number; deletions: number }>;
  if (headFullSha) {
    numstatMap = parseNumstat(runGit(cwd, ['diff', '--numstat', 'HEAD', '--']));
  } else {
    const cached = runGit(cwd, ['diff', '--numstat', '--cached']) ?? '';
    const unstaged = runGit(cwd, ['diff', '--numstat']) ?? '';
    numstatMap = parseNumstat(`${cached}\n${unstaged}`);
  }

  const dirtyFiles: DirtyFileEntry[] = parsedStatus.map((entry) => {
    const stat = numstatMap.get(entry.path);
    const additions =
      stat?.additions ??
      (entry.status === '??' ? countUntrackedLines(cwd, entry.path) : 0);
    const deletions = stat?.deletions ?? 0;
    return {
      path: redactSensitiveText(entry.path).text,
      status: entry.status,
      staged: entry.staged,
      additions,
      deletions,
    };
  });

  const totalAdd = dirtyFiles.reduce((acc, f) => acc + f.additions, 0);
  const totalDel = dirtyFiles.reduce((acc, f) => acc + f.deletions, 0);
  const diffSummary =
    dirtyFiles.length === 0
      ? 'clean working tree'
      : `${dirtyFiles.length} dirty file${dirtyFiles.length === 1 ? '' : 's'} (+${totalAdd} / -${totalDel})`;

  const recentCommits: CommitEntry[] = [];
  if (headFullSha) {
    const rawLog = runGit(cwd, [
      'log',
      '-n',
      '5',
      '--format=%h%x09%s%x09%cI',
    ]);
    if (rawLog) {
      for (const line of rawLog.replace(/\r\n/g, '\n').split('\n')) {
        if (!line.trim()) {
          continue;
        }
        const [sha, subject, timestamp] = line.split('\t');
        if (sha && subject !== undefined) {
          recentCommits.push({
            sha: sha.trim(),
            subject: redactSensitiveText(subject.trim()).text,
            ...(timestamp ? { timestamp: timestamp.trim() } : {}),
          });
        }
      }
    }
  }

  let compactDiff = '';
  if (maxDiffTokens > 0) {
    const rawDiff = headFullSha
      ? runGit(cwd, [
          'diff',
          `--unified=${contextLines}`,
          '--no-color',
          'HEAD',
          '--',
        ])
      : runGit(cwd, [
          'diff',
          `--unified=${contextLines}`,
          '--no-color',
          '--cached',
          '--',
        ]);
    compactDiff = buildCompactDiff(rawDiff, maxDiffTokens);
  }

  return {
    isGitRepo: true,
    branch,
    headSha,
    ...(headFullSha ? { headFullSha } : {}),
    headSubject,
    dirtyFiles,
    recentCommits,
    diffSummary,
    compactDiff,
  };
}

/**
 * Extracts up to 6 concise top bullets/constraints (<250 tokens total)
 * from `AGENTS.md` or `CLAUDE.md` when present in `cwd`.
 */
export function extractProjectInvariants(cwd: string): string[] {
  const rootDir = path.resolve(cwd);
  const candidates = ['AGENTS.md', 'CLAUDE.md'];
  const bullets: string[] = [];
  let usedTokens = 0;
  const maxBullets = 6;
  const maxTotalTokens = 240;

  for (const filename of candidates) {
    if (bullets.length >= maxBullets) {
      break;
    }
    const candidatePath = path.resolve(rootDir, filename);
    if (!candidatePath.startsWith(rootDir + path.sep)) {
      continue;
    }
    if (!fs.existsSync(candidatePath)) {
      continue;
    }
    try {
      const stat = fs.lstatSync(candidatePath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        continue;
      }
      const raw = fs.readFileSync(candidatePath, 'utf8');
      let inFence = false;
      for (const rawLine of raw.replace(/\r\n/g, '\n').split('\n')) {
        const trimmed = rawLine.trim();
        if (trimmed.startsWith('```')) {
          inFence = !inFence;
          continue;
        }
        if (inFence || !trimmed) {
          continue;
        }
        const bulletMatch = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(trimmed);
        if (!bulletMatch?.[1]) {
          continue;
        }
        const cleaned = redactSensitiveText(
          bulletMatch[1].replace(/\s+/g, ' ').trim(),
        ).text;
        if (cleaned.length < 6) {
          continue;
        }
        const concise =
          cleaned.length > 180 ? `${cleaned.slice(0, 177).trimEnd()}...` : cleaned;
        if (bullets.includes(concise)) {
          continue;
        }
        const itemTokens = estimateTokens(concise) + 2;
        if (usedTokens + itemTokens > maxTotalTokens) {
          break;
        }
        bullets.push(concise);
        usedTokens += itemTokens;
        if (bullets.length >= maxBullets) {
          break;
        }
      }
    } catch {
      // Ignore unreadable rule file
    }
  }

  return bullets;
}

/**
 * Compares live git HEAD, branch, dirty files, and capsule SHA-256 checksum
 * against the capsule's saved snapshot without executing any external verification commands.
 */
export function checkGitDrift(
  cwd: string,
  capsule: BatonCapsule,
): DriftCheckResult {
  const actualChecksum = computeCapsuleChecksum(capsule);
  const checksumValid = actualChecksum === capsule.checksum;
  const current = collectGitSnapshot(cwd, { maxDiffTokens: 0 });

  const branchChanged =
    capsule.git.isGitRepo &&
    current.isGitRepo &&
    capsule.git.branch !== current.branch;

  let headChanged = false;
  if (capsule.git.isGitRepo && current.isGitRepo) {
    if (capsule.git.headFullSha && current.headFullSha) {
      headChanged = capsule.git.headFullSha !== current.headFullSha;
    } else {
      headChanged =
        !current.headSha.startsWith(capsule.git.headSha) &&
        !capsule.git.headSha.startsWith(current.headSha);
    }
  }

  const commitsSincePack: CommitEntry[] = [];
  const savedShaRef = capsule.git.headFullSha ?? capsule.git.headSha;
  if (
    headChanged &&
    HEX_SHA_RE.test(savedShaRef) &&
    current.headSha !== 'unborn'
  ) {
    const rawRange = runGit(cwd, [
      'log',
      '--format=%h%x09%s%x09%cI',
      '-n',
      '10',
      `${savedShaRef}..HEAD`,
    ]);
    if (rawRange) {
      for (const line of rawRange.replace(/\r\n/g, '\n').split('\n')) {
        if (!line.trim()) {
          continue;
        }
        const [sha, subject, timestamp] = line.split('\t');
        if (sha && subject !== undefined) {
          commitsSincePack.push({
            sha: sha.trim(),
            subject: redactSensitiveText(subject.trim()).text,
            ...(timestamp ? { timestamp: timestamp.trim() } : {}),
          });
        }
      }
    }
  }

  const savedMap = new Map(
    capsule.git.dirtyFiles
      .filter((f) => !isInternalBatonPath(f.path))
      .map((f) => [f.path, f]),
  );
  const currentMap = new Map(
    current.dirtyFiles
      .filter((f) => !isInternalBatonPath(f.path))
      .map((f) => [f.path, f]),
  );

  const fileChanges: DriftFileChange[] = [];
  const allPaths = Array.from(
    new Set([...savedMap.keys(), ...currentMap.keys()]),
  ).sort();

  for (const filePath of allPaths) {
    const saved = savedMap.get(filePath);
    const live = currentMap.get(filePath);

    if (!saved && live) {
      fileChanges.push({
        path: filePath,
        change: 'added_dirty',
        after: `${live.status} (+${live.additions}/-${live.deletions})`,
      });
    } else if (saved && !live) {
      fileChanges.push({
        path: filePath,
        change: 'cleaned',
        before: `${saved.status} (+${saved.additions}/-${saved.deletions})`,
      });
    } else if (saved && live) {
      if (saved.status !== live.status) {
        fileChanges.push({
          path: filePath,
          change: 'status_changed',
          before: `${saved.status} (+${saved.additions}/-${saved.deletions})`,
          after: `${live.status} (+${live.additions}/-${live.deletions})`,
        });
      } else if (
        saved.additions !== live.additions ||
        saved.deletions !== live.deletions
      ) {
        fileChanges.push({
          path: filePath,
          change: 'stats_changed',
          before: `+${saved.additions}/-${saved.deletions}`,
          after: `+${live.additions}/-${live.deletions}`,
        });
      }
    }
  }

  const hasDrift =
    !checksumValid ||
    branchChanged ||
    headChanged ||
    fileChanges.length > 0;

  const reasons: string[] = [];
  if (!checksumValid) {
    reasons.push('capsule SHA-256 checksum mismatch');
  }
  if (branchChanged) {
    reasons.push(`branch switched (${capsule.git.branch} -> ${current.branch})`);
  }
  if (headChanged) {
    reasons.push(
      `HEAD moved (${capsule.git.headSha} -> ${current.headSha}${commitsSincePack.length > 0 ? `, +${commitsSincePack.length} commit${commitsSincePack.length === 1 ? '' : 's'}` : ''})`,
    );
  }
  if (fileChanges.length > 0) {
    reasons.push(
      `${fileChanges.length} dirty file change${fileChanges.length === 1 ? '' : 's'}`,
    );
  }

  const summary = hasDrift
    ? `Workspace drift detected since Hop #${capsule.hopNumber}: ${reasons.join('; ')}.`
    : `Workspace matches Hop #${capsule.hopNumber} (${capsule.git.branch}@${capsule.git.headSha}) with valid SHA-256 checksum.`;

  return {
    capsuleId: capsule.id,
    hopNumber: capsule.hopNumber,
    checkedAt: new Date().toISOString(),
    checksumValid,
    expectedChecksum: capsule.checksum,
    actualChecksum,
    hasDrift,
    branchChanged,
    savedBranch: capsule.git.branch,
    currentBranch: current.branch,
    headChanged,
    savedHeadSha: capsule.git.headSha,
    currentHeadSha: current.headSha,
    commitsSincePack,
    fileChanges,
    summary,
  };
}
