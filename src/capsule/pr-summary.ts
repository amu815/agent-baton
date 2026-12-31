import type { BatonCapsule } from '../types.js';
import { redactSensitiveText } from '../redact/secrets.js';

function scrub(text: string): string {
  return redactSensitiveText(text).text.trim();
}

function collectUnique(
  capsules: readonly BatonCapsule[],
  pick: (capsule: BatonCapsule) => readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const capsule of capsules) {
    for (const raw of pick(capsule)) {
      const item = scrub(raw);
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

/**
 * Builds a GitHub Pull Request description Markdown summarizing a multi-hop
 * relay chain stored in `.baton/runs/` (goal, decisions, dead-ends, verify commands).
 */
export function formatPrSummaryMarkdown(capsules: readonly BatonCapsule[]): string {
  if (capsules.length === 0) {
    throw new Error('At least one capsule is required to generate a PR summary.');
  }

  const sorted = [...capsules].sort((a, b) => {
    if (a.hopNumber !== b.hopNumber) {
      return a.hopNumber - b.hopNumber;
    }
    return a.createdAt.localeCompare(b.createdAt);
  });

  const goal = scrub(sorted.find((c) => c.goal.trim())?.goal ?? '');
  const decisions = collectUnique(sorted, (c) => c.decisions);
  const deadEnds = collectUnique(sorted, (c) => c.deadEnds);

  const verifyCommands: Array<{ command: string; hops: number[] }> = [];
  const verifyIndex = new Map<string, number>();
  for (const capsule of sorted) {
    if (!capsule.verifyCommand) {
      continue;
    }
    const command = scrub(capsule.verifyCommand);
    if (!command) {
      continue;
    }
    const existingIdx = verifyIndex.get(command);
    if (existingIdx !== undefined) {
      const entry = verifyCommands[existingIdx]!;
      if (!entry.hops.includes(capsule.hopNumber)) {
        entry.hops.push(capsule.hopNumber);
      }
    } else {
      verifyIndex.set(command, verifyCommands.length);
      verifyCommands.push({ command, hops: [capsule.hopNumber] });
    }
  }

  const last = sorted[sorted.length - 1]!;
  const gitBranches = Array.from(
    new Set(sorted.filter((c) => c.git.isGitRepo).map((c) => c.git.branch)),
  );
  const route = Array.from(new Set(sorted.map((c) => c.fromAgent)))
    .concat(sorted.filter((c, i) => i === sorted.length - 1).map((c) => c.toAgent))
    .join(' -> ');

  const lines: string[] = [];

  lines.push('## Summary');
  lines.push('');
  if (goal) {
    lines.push(goal);
  } else {
    lines.push(`Completed ${sorted.length}-hop agent relay ending on hop #${last.hopNumber}.`);
  }
  lines.push('');

  if (decisions.length > 0) {
    lines.push('## Key Decisions');
    lines.push('');
    for (const item of decisions) {
      lines.push(`- ${item}`);
    }
    lines.push('');
  }

  if (deadEnds.length > 0) {
    lines.push('## Approaches Ruled Out (Dead-Ends)');
    lines.push('');
    for (const item of deadEnds) {
      lines.push(`- ${item}`);
    }
    lines.push('');
  }

  lines.push('## Verification');
  lines.push('');
  if (verifyCommands.length > 0) {
    lines.push('Suggested across relay hops (inspect before running):');
    lines.push('');
    lines.push('```sh');
    for (const entry of verifyCommands) {
      lines.push(entry.command);
    }
    lines.push('```');
  } else {
    lines.push('_No verification commands recorded in the relay capsules._');
  }
  lines.push('');

  lines.push('## Relay Chain');
  lines.push('');
  if (gitBranches.length > 0) {
    lines.push(`- **Branch:** ${gitBranches.map((b) => `\`${scrub(b)}\``).join(', ')}`);
    lines.push(`- **Route:** \`${scrub(route)}\` (${sorted.length} hops)`);
  }
  for (const capsule of sorted) {
    const gitRef = capsule.git.isGitRepo
      ? `\`${scrub(capsule.git.branch)}@${scrub(capsule.git.headSha)}\``
      : 'non-git';
    lines.push(
      `- Hop #${capsule.hopNumber}: \`${capsule.fromAgent} -> ${capsule.toAgent}\` (${gitRef})`,
    );
  }

  return lines.join('\n').trimEnd() + '\n';
}
