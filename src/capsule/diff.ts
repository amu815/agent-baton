import type {
  AgentTarget,
  BatonCapsule,
  CommitEntry,
  DirtyFileEntry,
  DriftFileChange,
} from '../types.js';
import { isInternalBatonPath } from '../git/snapshot.js';
import { listCapsules, loadCapsuleById } from '../store/storage.js';

export interface StringListDiff {
  added: string[];
  removed: string[];
}

export interface ValueChange {
  before: string;
  after: string;
}

export interface HopEndpoint {
  id: string;
  hopNumber: number;
  fromAgent: AgentTarget;
  toAgent: AgentTarget;
}

export interface HopGitDiff {
  branchChanged: boolean;
  headChanged: boolean;
  before: string;
  after: string;
}

export interface HopDiffResult {
  from: HopEndpoint;
  to: HopEndpoint;
  facts: StringListDiff;
  decisions: StringListDiff;
  deadEnds: StringListDiff;
  todos: StringListDiff;
  goalChange: ValueChange | null;
  nextStepChange: ValueChange | null;
  git: HopGitDiff;
  commitsAdded: CommitEntry[];
  touchedFiles: DriftFileChange[];
  hasChanges: boolean;
  summary: string;
}

function diffStringLists(
  beforeItems: readonly string[],
  afterItems: readonly string[],
): StringListDiff {
  const beforeSet = new Set(beforeItems);
  const afterSet = new Set(afterItems);

  const added: string[] = [];
  const addedSeen = new Set<string>();
  for (const item of afterItems) {
    if (!beforeSet.has(item) && !addedSeen.has(item)) {
      addedSeen.add(item);
      added.push(item);
    }
  }

  const removed: string[] = [];
  const removedSeen = new Set<string>();
  for (const item of beforeItems) {
    if (!afterSet.has(item) && !removedSeen.has(item)) {
      removedSeen.add(item);
      removed.push(item);
    }
  }

  return { added, removed };
}

function formatDirtyState(file: DirtyFileEntry): string {
  return `${file.status} (+${file.additions}/-${file.deletions})`;
}

function formatDirtyStats(file: DirtyFileEntry): string {
  return `+${file.additions}/-${file.deletions}`;
}

function diffTouchedFiles(
  beforeFiles: readonly DirtyFileEntry[],
  afterFiles: readonly DirtyFileEntry[],
): DriftFileChange[] {
  const beforeMap = new Map(
    beforeFiles
      .filter((f) => !isInternalBatonPath(f.path))
      .map((f) => [f.path, f]),
  );
  const afterMap = new Map(
    afterFiles
      .filter((f) => !isInternalBatonPath(f.path))
      .map((f) => [f.path, f]),
  );

  const allPaths = Array.from(
    new Set([...beforeMap.keys(), ...afterMap.keys()]),
  ).sort();

  const changes: DriftFileChange[] = [];
  for (const filePath of allPaths) {
    const before = beforeMap.get(filePath);
    const after = afterMap.get(filePath);

    if (!before && after) {
      changes.push({
        path: filePath,
        change: 'added_dirty',
        after: formatDirtyState(after),
      });
    } else if (before && !after) {
      changes.push({
        path: filePath,
        change: 'cleaned',
        before: formatDirtyState(before),
      });
    } else if (before && after) {
      if (before.status !== after.status) {
        changes.push({
          path: filePath,
          change: 'status_changed',
          before: formatDirtyState(before),
          after: formatDirtyState(after),
        });
      } else if (
        before.additions !== after.additions ||
        before.deletions !== after.deletions
      ) {
        changes.push({
          path: filePath,
          change: 'stats_changed',
          before: formatDirtyStats(before),
          after: formatDirtyStats(after),
        });
      }
    }
  }

  return changes;
}

function isHeadChanged(before: BatonCapsule, after: BatonCapsule): boolean {
  if (!before.git.isGitRepo || !after.git.isGitRepo) {
    return false;
  }
  if (before.git.headFullSha && after.git.headFullSha) {
    return before.git.headFullSha !== after.git.headFullSha;
  }
  return (
    !after.git.headSha.startsWith(before.git.headSha) &&
    !before.git.headSha.startsWith(after.git.headSha)
  );
}

function formatGitLabel(capsule: BatonCapsule): string {
  if (!capsule.git.isGitRepo) {
    return 'non-git workspace';
  }
  return `${capsule.git.branch}@${capsule.git.headSha}`;
}

function toEndpoint(capsule: BatonCapsule): HopEndpoint {
  return {
    id: capsule.id,
    hopNumber: capsule.hopNumber,
    fromAgent: capsule.fromAgent,
    toAgent: capsule.toAgent,
  };
}

/**
 * Pure, read-only comparison of two saved capsules (direction: before -> after).
 * Reads only pre-scrubbed snapshot fields; never executes git or verifyCommand.
 */
export function diffCapsules(
  before: BatonCapsule,
  after: BatonCapsule,
): HopDiffResult {
  const facts = diffStringLists(before.facts, after.facts);
  const decisions = diffStringLists(before.decisions, after.decisions);
  const deadEnds = diffStringLists(before.deadEnds, after.deadEnds);
  const todos = diffStringLists(before.todos, after.todos);
  const goalChange =
    before.goal !== after.goal
      ? { before: before.goal, after: after.goal }
      : null;
  const nextStepChange =
    before.nextStep !== after.nextStep
      ? { before: before.nextStep, after: after.nextStep }
      : null;

  const beforeShas = new Set<string>();
  for (const commit of before.git.recentCommits) {
    beforeShas.add(commit.sha);
  }
  if (before.git.headFullSha) {
    beforeShas.add(before.git.headFullSha);
  }

  const seenCommits = new Set<string>();
  const commitsAdded: CommitEntry[] = [];
  for (const commit of after.git.recentCommits) {
    if (
      beforeShas.has(commit.sha) ||
      (before.git.headFullSha?.startsWith(commit.sha) ?? false) ||
      seenCommits.has(commit.sha)
    ) {
      continue;
    }
    seenCommits.add(commit.sha);
    commitsAdded.push({ ...commit });
  }

  const touchedFiles = diffTouchedFiles(
    before.git.dirtyFiles,
    after.git.dirtyFiles,
  );
  const branchChanged = Boolean(
    before.git.isGitRepo &&
      after.git.isGitRepo &&
      before.git.branch !== after.git.branch,
  );
  const headChanged = isHeadChanged(before, after);

  const hasChanges = Boolean(
    facts.added.length > 0 ||
      facts.removed.length > 0 ||
      decisions.added.length > 0 ||
      decisions.removed.length > 0 ||
      deadEnds.added.length > 0 ||
      deadEnds.removed.length > 0 ||
      todos.added.length > 0 ||
      todos.removed.length > 0 ||
      goalChange ||
      nextStepChange ||
      branchChanged ||
      headChanged ||
      commitsAdded.length > 0 ||
      touchedFiles.length > 0,
  );

  const summaryParts: string[] = [];
  const addedItems =
    facts.added.length +
    decisions.added.length +
    deadEnds.added.length +
    todos.added.length;
  const removedItems =
    facts.removed.length +
    decisions.removed.length +
    deadEnds.removed.length +
    todos.removed.length;
  summaryParts.push(`+${addedItems} item(s), -${removedItems} item(s)`);
  summaryParts.push(
    `${touchedFiles.length} touched file change(s), ${commitsAdded.length} new commit(s)`,
  );

  const summary = hasChanges
    ? `Hop #${before.hopNumber} -> Hop #${after.hopNumber}: ${summaryParts.join('; ')}.`
    : `No changes between Hop #${before.hopNumber} and Hop #${after.hopNumber}.`;

  return {
    from: toEndpoint(before),
    to: toEndpoint(after),
    facts,
    decisions,
    deadEnds,
    todos,
    goalChange,
    nextStepChange,
    git: {
      branchChanged,
      headChanged,
      before: formatGitLabel(before),
      after: formatGitLabel(after),
    },
    commitsAdded,
    touchedFiles,
    hasChanges,
    summary,
  };
}

function describeAvailableHops(cwd: string): string {
  const available = listCapsules(cwd);
  if (available.length === 0) {
    return 'No capsules found in .baton/runs/. Run `agent-baton pack` first.';
  }
  const preview = available
    .slice(0, 8)
    .map((c) => `#${c.hopNumber} (${c.id})`)
    .join(', ');
  const more = available.length > 8 ? `, ... (${available.length} total)` : '';
  return `Available hops: ${preview}${more}.`;
}

/**
 * Resolves a CLI hop selector (numeric hopNumber like "2", or capsule ID
 * like "hop-002-a1b2c3d4") to a capsule stored in .baton/runs/.
 */
export function resolveCapsuleSelector(
  cwd: string,
  selector: string,
): BatonCapsule {
  const trimmed = selector.trim();
  if (!trimmed) {
    throw new Error('Hop selector cannot be empty.');
  }

  // loadCapsuleById enforces safe ID + path containment (throws on traversal IDs).
  const byId = loadCapsuleById(cwd, trimmed);
  if (byId) {
    return byId;
  }

  if (/^\d+$/.test(trimmed)) {
    const hopNumber = Number(trimmed);
    const byHop = listCapsules(cwd).find((c) => c.hopNumber === hopNumber);
    if (byHop) {
      return byHop;
    }
  }

  throw new Error(
    `Hop "${trimmed}" not found in .baton/runs/. ${describeAvailableHops(cwd)}`,
  );
}
