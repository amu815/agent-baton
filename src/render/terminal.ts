import type { BatonCapsule, DriftCheckResult } from '../types.js';
import type { HopDiffResult, StringListDiff } from '../capsule/diff.js';
import { getAgentLaunchHint } from '../capsule/format.js';

export interface TerminalRenderOptions {
  color?: boolean;
}

interface Palette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  magenta: (s: string) => string;
  blue: (s: string) => string;
}

export function isColorEnabled(explicit?: boolean): boolean {
  if ('NO_COLOR' in process.env) {
    return false;
  }
  if (explicit !== undefined) {
    return explicit;
  }
  return Boolean(process.stdout.isTTY);
}

function makePalette(enableColor: boolean): Palette {
  if (!enableColor) {
    const id = (s: string): string => s;
    return {
      bold: id,
      dim: id,
      cyan: id,
      green: id,
      yellow: id,
      red: id,
      magenta: id,
      blue: id,
    };
  }
  const wrap =
    (open: string, close = '\x1b[0m') =>
    (s: string): string =>
      `${open}${s}${close}`;
  return {
    bold: wrap('\x1b[1m'),
    dim: wrap('\x1b[2m'),
    cyan: wrap('\x1b[36m'),
    green: wrap('\x1b[32m'),
    yellow: wrap('\x1b[33m'),
    red: wrap('\x1b[31m'),
    magenta: wrap('\x1b[35m'),
    blue: wrap('\x1b[34m'),
  };
}

export function renderPackView(
  capsule: BatonCapsule,
  opts?: TerminalRenderOptions & { savedPath?: string },
): string {
  const c = makePalette(isColorEnabled(opts?.color));
  const hint = getAgentLaunchHint(capsule.toAgent);
  const lines: string[] = [];

  lines.push(
    `${c.bold(c.cyan('BATON PACKED'))}  Hop #${capsule.hopNumber} (${c.magenta(capsule.fromAgent)} -> ${c.green(capsule.toAgent)})  ${c.dim(`[${capsule.id}]`)}`,
  );
  lines.push(c.dim('─'.repeat(72)));
  lines.push(`${c.bold('Goal:')}       ${capsule.goal}`);
  lines.push(`${c.bold('Next Step:')}  ${capsule.nextStep}`);

  const gitInfo = capsule.git.isGitRepo
    ? `${capsule.git.branch}@${capsule.git.headSha} (${capsule.git.diffSummary})`
    : 'non-git workspace';
  lines.push(`${c.bold('Git State:')}  ${gitInfo}`);
  lines.push(
    `${c.bold('Tokens:')}     ${c.green(`${capsule.metrics.capsuleTokens.toLocaleString()} tok`)} / budget ${capsule.metrics.tokenBudget.toLocaleString()}  ${c.dim(`(raw ${capsule.metrics.rawInputTokens.toLocaleString()} -> ${capsule.metrics.compressionPercent}% saved)`)}`,
  );
  lines.push(
    `${c.bold('Preserved:')}  ${capsule.deadEnds.length} dead-end(s), ${capsule.facts.length} fact(s), ${capsule.decisions.length} decision(s)`,
  );

  if (capsule.metrics.secretsRedacted > 0) {
    lines.push(
      `${c.bold('Scrubbed:')}   ${c.yellow(`${capsule.metrics.secretsRedacted} secret/path item(s) redacted`)} (${capsule.metrics.redactedCategories.join(', ')})`,
    );
  } else {
    lines.push(`${c.bold('Scrubbed:')}   0 secrets detected`);
  }

  lines.push(
    `${c.bold('Checksum:')}   ${c.dim(`sha256:${capsule.checksum.slice(0, 16)}...`)}`,
  );

  if (opts?.savedPath) {
    lines.push(`${c.bold('Saved To:')}   ${opts.savedPath}`);
  }

  lines.push(c.dim('─'.repeat(72)));
  lines.push(`${c.bold('Resume')} (${hint.displayName}): ${c.cyan(hint.cliHint)}`);

  return lines.join('\n');
}

export function renderResumeView(
  capsule: BatonCapsule,
  prompt: string,
  opts?: TerminalRenderOptions & {
    drift?: DriftCheckResult;
    copied?: boolean;
    copyAttempted?: boolean;
  },
): string {
  const c = makePalette(isColorEnabled(opts?.color));
  const lines: string[] = [];

  lines.push(
    `${c.bold(c.green('BATON RESUME'))}  Hop #${capsule.hopNumber} (${capsule.fromAgent} -> ${capsule.toAgent})  ${c.dim(`[${capsule.id}]`)}`,
  );

  if (opts?.drift) {
    if (opts.drift.hasDrift || !opts.drift.checksumValid) {
      lines.push(`${c.yellow('! DRIFT WARNING:')} ${opts.drift.summary}`);
    } else {
      lines.push(`${c.green('✓ LIVE CHECK:')} ${opts.drift.summary}`);
    }
  }

  if (opts?.copyAttempted) {
    lines.push(
      opts.copied
        ? c.green('✓ Copied handoff prompt to system clipboard.')
        : c.yellow('! Clipboard utility unavailable; printing handoff prompt below.'),
    );
  }

  lines.push(c.dim('─'.repeat(72)));
  lines.push(prompt.trimEnd());
  return lines.join('\n');
}

export function renderCheckView(
  drift: DriftCheckResult,
  opts?: TerminalRenderOptions,
): string {
  const c = makePalette(isColorEnabled(opts?.color));
  const lines: string[] = [];

  const badge =
    !drift.checksumValid
      ? c.bold(c.red('INTEGRITY FAILED'))
      : drift.hasDrift
        ? c.bold(c.yellow('DRIFT DETECTED'))
        : c.bold(c.green('IN SYNC'));

  lines.push(
    `${badge}  Capsule ${c.cyan(drift.capsuleId)} (Hop #${drift.hopNumber})`,
  );
  lines.push(c.dim('─'.repeat(72)));
  lines.push(
    `${c.bold('Checksum:')}  ${drift.checksumValid ? c.green(`valid (${drift.actualChecksum.slice(0, 16)}...)`) : c.red(`MISMATCH (expected ${drift.expectedChecksum.slice(0, 12)}, actual ${drift.actualChecksum.slice(0, 12)})`)}`,
  );
  lines.push(
    `${c.bold('Branch:')}    ${drift.branchChanged ? c.yellow(`${drift.savedBranch} -> ${drift.currentBranch}`) : drift.currentBranch}`,
  );
  lines.push(
    `${c.bold('HEAD SHA:')}  ${drift.headChanged ? c.yellow(`${drift.savedHeadSha} -> ${drift.currentHeadSha}`) : drift.currentHeadSha}`,
  );

  if (drift.commitsSincePack.length > 0) {
    lines.push(`${c.bold('New Commits Since Pack:')}`);
    for (const commit of drift.commitsSincePack) {
      lines.push(`  - ${c.cyan(commit.sha)} ${commit.subject}`);
    }
  }

  if (drift.fileChanges.length > 0) {
    lines.push(`${c.bold('Working Tree Changes Since Pack:')}`);
    for (const fc of drift.fileChanges) {
      const detail =
        fc.before || fc.after
          ? ` (${fc.before ?? 'clean'} -> ${fc.after ?? 'clean'})`
          : '';
      lines.push(`  - [${c.yellow(fc.change)}] ${fc.path}${detail}`);
    }
  }

  lines.push(c.dim('─'.repeat(72)));
  lines.push(drift.summary);
  return lines.join('\n');
}

export function renderHistoryView(
  capsules: BatonCapsule[],
  opts?: TerminalRenderOptions & { htmlPath?: string; svgPath?: string },
): string {
  const c = makePalette(isColorEnabled(opts?.color));
  if (capsules.length === 0) {
    return `${c.yellow('No relay capsules found in .baton/runs/.')} Run \`agent-baton pack\` to create Hop #1.`;
  }

  const lines: string[] = [];
  lines.push(
    `${c.bold(c.cyan('BATON RELAY HISTORY'))}  (${capsules.length} hop${capsules.length === 1 ? '' : 's'})`,
  );
  lines.push(c.dim('─'.repeat(76)));

  for (const cap of capsules) {
    const hopLabel = c.bold(`Hop #${cap.hopNumber}`);
    const route = `${c.magenta(cap.fromAgent)} -> ${c.green(cap.toAgent)}`;
    const gitTag = cap.git.isGitRepo
      ? `${cap.git.branch}@${cap.git.headSha}`
      : 'non-git';
    lines.push(
      `${hopLabel}  ${route}  ${c.dim(cap.id)}  [${gitTag}]  ${c.cyan(`${cap.metrics.capsuleTokens} tok`)} (${cap.metrics.compressionPercent}% saved)`,
    );
    lines.push(`  Goal: ${cap.goal}`);
    lines.push(
      `  Next: ${cap.nextStep}  ${c.dim(`| ${cap.deadEnds.length} dead-end(s), ${cap.facts.length} fact(s), ${cap.metrics.secretsRedacted} redacted`)}`,
    );
  }

  if (opts?.htmlPath || opts?.svgPath) {
    lines.push(c.dim('─'.repeat(76)));
    if (opts.htmlPath) {
      lines.push(`${c.green('✓')} Interactive HTML Timeline: ${opts.htmlPath}`);
    }
    if (opts.svgPath) {
      lines.push(`${c.green('✓')} Relay Card SVG:           ${opts.svgPath}`);
    }
  }

  return lines.join('\n');
}

export function renderDemoView(
  capsules: BatonCapsule[],
  opts?: TerminalRenderOptions & { htmlPath?: string; svgPath?: string },
): string {
  const c = makePalette(isColorEnabled(opts?.color));
  const totalRaw = capsules.reduce(
    (sum, cap) => sum + cap.metrics.rawInputTokens,
    0,
  );
  const totalBaton = capsules.reduce(
    (sum, cap) => sum + cap.metrics.capsuleTokens,
    0,
  );
  const overallCompression =
    totalRaw > 0
      ? Number((((totalRaw - totalBaton) / totalRaw) * 100).toFixed(1))
      : 0;
  const maxDeadEnds = capsules.reduce(
    (max, cap) => Math.max(max, cap.deadEnds.length),
    0,
  );
  const totalRedacted = capsules.reduce(
    (sum, cap) => sum + cap.metrics.secretsRedacted,
    0,
  );

  const lines: string[] = [];
  lines.push(
    `${c.bold(c.cyan('AGENT-BATON'))} ${c.dim('—')} ${c.bold('3-Hop Cross-Agent Session Relay Demo')}`,
  );
  lines.push(c.dim('═'.repeat(76)));
  lines.push(
    `${c.bold('Chain Compression:')} ${totalRaw.toLocaleString()} raw tok -> ${c.green(`${totalBaton.toLocaleString()} baton tok`)} (${c.bold(`${overallCompression}% saved`)})`,
  );
  lines.push(
    `${c.bold('Safety & Memory:')}   ${c.yellow(`${maxDeadEnds} dead-ends preserved across all hops`)} | ${c.green(`${totalRedacted} secrets scrubbed`)} | SHA-256 verified`,
  );
  lines.push(c.dim('─'.repeat(76)));

  for (const cap of capsules) {
    const reason = cap.handoffReason ? ` (${cap.handoffReason})` : '';
    lines.push(
      `${c.bold(c.cyan(`[Hop #${cap.hopNumber}]`))} ${c.magenta(cap.fromAgent)} -> ${c.green(cap.toAgent)}${c.dim(reason)}  ${c.dim(`${cap.git.branch}@${cap.git.headSha}`)}`,
    );
    lines.push(
      `  ${c.bold('Tokens:')}    ${cap.metrics.rawInputTokens.toLocaleString()} raw -> ${c.green(`${cap.metrics.capsuleTokens.toLocaleString()} baton`)} (${cap.metrics.compressionPercent}% compression, ${cap.metrics.secretsRedacted} redacted)`,
    );
    lines.push(`  ${c.bold('Next Step:')} ${cap.nextStep}`);
    if (cap.deadEnds[0]) {
      lines.push(`  ${c.yellow('Dead-End:')}  ${cap.deadEnds[0]}`);
    }
    if (cap.facts[cap.facts.length - 1]) {
      lines.push(`  ${c.green('Fact:')}      ${cap.facts[cap.facts.length - 1]}`);
    }
    lines.push('');
  }

  lines.push(c.dim('─'.repeat(76)));
  if (opts?.htmlPath) {
    lines.push(`${c.green('✓')} Exported Interactive Timeline HTML: ${opts.htmlPath}`);
  }
  if (opts?.svgPath) {
    lines.push(`${c.green('✓')} Exported Relay Card SVG:           ${opts.svgPath}`);
  }
  lines.push(
    `${c.dim('Try in any repo:')} ${c.cyan('agent-baton log dead-end "..." && agent-baton pack --to codex')}`,
  );

  return lines.join('\n');
}

export function renderDiffView(
  diff: HopDiffResult,
  opts?: TerminalRenderOptions,
): string {
  const c = makePalette(isColorEnabled(opts?.color));
  const lines: string[] = [];

  lines.push(
    `${c.bold(c.cyan('BATON DIFF'))}  Hop #${diff.from.hopNumber} -> Hop #${diff.to.hopNumber}${diff.hasChanges ? '' : `  ${c.dim('(no changes)')}`}`,
  );
  lines.push(c.dim('─'.repeat(76)));
  lines.push(`${c.bold('Capsules:')}  ${c.dim(diff.from.id)} -> ${c.dim(diff.to.id)}`);
  lines.push(
    `${c.bold('Git:')}       ${diff.git.headChanged || diff.git.branchChanged ? c.yellow(`${diff.git.before} -> ${diff.git.after}`) : diff.git.after}`,
  );

  if (!diff.hasChanges) {
    lines.push(c.dim('─'.repeat(76)));
    lines.push(diff.summary);
    return lines.join('\n');
  }

  if (diff.goalChange) {
    lines.push(`${c.bold('Goal:')}      ${diff.goalChange.before} -> ${diff.goalChange.after}`);
  }
  if (diff.nextStepChange) {
    lines.push(
      `${c.bold('Next Step:')} ${c.dim(diff.nextStepChange.before)} -> ${c.green(diff.nextStepChange.after)}`,
    );
  }

  const renderListDiff = (title: string, d: StringListDiff): void => {
    lines.push(`${c.bold(`${title}:`)} ${c.green(`+${d.added.length}`)} / ${c.red(`-${d.removed.length}`)}`);
    for (const item of d.added) {
      lines.push(`  ${c.green('+')} ${item}`);
    }
    for (const item of d.removed) {
      lines.push(`  ${c.red('-')} ${item}`);
    }
  };

  renderListDiff('Facts', diff.facts);
  renderListDiff('Decisions', diff.decisions);
  renderListDiff('Dead-Ends', diff.deadEnds);
  renderListDiff('Todos', diff.todos);

  lines.push(`${c.bold('Touched Files:')} ${diff.touchedFiles.length}`);
  for (const f of diff.touchedFiles) {
    const detail = f.before && f.after
      ? `(${f.before} -> ${f.after})`
      : f.after
        ? `(${f.after})`
        : `(was ${f.before ?? 'clean'})`;
    lines.push(`  - [${c.yellow(f.change)}] ${f.path} ${detail}`);
  }

  lines.push(`${c.bold('New Commits:')} ${diff.commitsAdded.length}`);
  for (const commit of diff.commitsAdded) {
    lines.push(`  - ${c.cyan(commit.sha)} ${commit.subject}`);
  }

  lines.push(c.dim('─'.repeat(76)));
  lines.push(diff.summary);
  return lines.join('\n');
}
