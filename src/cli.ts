#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_TARGETS,
  isAgentTarget,
  PACKAGE_VERSION,
  parseJournalKind,
  type AgentTarget,
} from './types.js';
import {
  appendJournalEntry,
  listCapsules,
  loadCapsuleById,
  loadLatestCapsule,
} from './store/storage.js';
import { packCapsule } from './capsule/pack.js';
import { formatResumePrompt } from './capsule/format.js';
import { checkGitDrift } from './git/snapshot.js';
import { getDemoRelayChain } from './demo/fixtures.js';
import {
  renderCheckView,
  renderDemoView,
  renderHistoryView,
  renderPackView,
  renderResumeView,
} from './render/terminal.js';
import { renderTimelineHtml } from './render/html.js';
import { renderRelayCardSvg } from './render/svg.js';
import { startMcpServer } from './mcp/server.js';
import {
  installSkill,
  isSkillInstallTarget,
  loadBundledSkillMarkdown,
  SKILL_INSTALL_TARGETS,
} from './skill/install.js';

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  cwd?: string;
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const BOOLEAN_FLAGS = new Set([
  '--help',
  '-h',
  '--version',
  '-v',
  '--json',
  '--copy',
  '--clear-journal',
  '--demo',
  '--print',
  '--global',
  '--strict',
]);

function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) {
      i += 1;
      continue;
    }

    if (arg === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        const rest = argv[j];
        if (rest !== undefined) {
          positionals.push(rest);
        }
      }
      break;
    }

    if (arg.startsWith('--') && arg.includes('=')) {
      const eqIdx = arg.indexOf('=');
      const key = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (BOOLEAN_FLAGS.has(key)) {
        if (val !== 'false' && val !== '0') {
          booleans.add(key);
        }
      } else {
        const arr = flags.get(key) ?? [];
        arr.push(val);
        flags.set(key, arr);
      }
      i += 1;
      continue;
    }

    if (BOOLEAN_FLAGS.has(arg)) {
      booleans.add(arg);
      i += 1;
      continue;
    }

    if (arg.startsWith('-')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        const arr = flags.get(arg) ?? [];
        arr.push(next);
        flags.set(arg, arr);
        i += 2;
        continue;
      }
      // Flag supplied without value (e.g. missing required argument)
      flags.set(arg, flags.get(arg) ?? []);
      i += 1;
      continue;
    }

    positionals.push(arg);
    i += 1;
  }

  return { positionals, flags, booleans };
}

function getLastFlag(flags: Map<string, string[]>, name: string): string | undefined {
  const list = flags.get(name);
  if (!list || list.length === 0) {
    return undefined;
  }
  return list[list.length - 1];
}

function getAllFlags(flags: Map<string, string[]>, ...names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const list = flags.get(name);
    if (list) {
      out.push(...list);
    }
  }
  return out;
}

interface ClipboardCommand {
  cmd: string;
  args: string[];
  utf16?: boolean;
}

interface ClipboardEnvironment {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  release: string;
}

interface ClipboardOptions {
  input: string | Buffer;
  encoding: 'utf8';
  shell: false;
  stdio: ['pipe', 'ignore', 'ignore'];
  timeout: number;
}

type ClipboardRunner = (
  cmd: string,
  args: string[],
  options: ClipboardOptions,
) => unknown;

function clipboardEnvironment(): ClipboardEnvironment {
  return { platform: process.platform, env: process.env, release: os.release() };
}

function isWsl({ platform, env, release }: ClipboardEnvironment): boolean {
  return platform === 'linux' &&
    (Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || /microsoft/i.test(release));
}

export function getClipboardCandidates(runtime: ClipboardEnvironment): ClipboardCommand[] {
  if (runtime.platform === 'darwin') return [{ cmd: 'pbcopy', args: [] }];

  const clip: ClipboardCommand = { cmd: 'clip.exe', args: [], utf16: true };
  if (runtime.platform === 'win32') {
    // Read the prompt from stdin, not from a shell command or argument.
    const script = '[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())';
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script];
    return [
      { cmd: 'powershell.exe', args },
      { cmd: 'pwsh.exe', args },
      clip,
    ];
  }

  const wayland: ClipboardCommand = { cmd: 'wl-copy', args: [] };
  const x11: ClipboardCommand[] = [
    { cmd: 'xclip', args: ['-selection', 'clipboard'] },
    { cmd: 'xsel', args: ['--clipboard', '--input'] },
  ];
  const wsl = isWsl(runtime);
  if (runtime.env.WAYLAND_DISPLAY) return [wayland, ...(wsl ? [clip] : []), ...x11];
  if (wsl) return [clip, ...x11, wayland];
  if (runtime.env.DISPLAY) return [...x11, wayland];
  return [wayland, ...x11];
}

export function clipboardFallbackHint(runtime: ClipboardEnvironment): string {
  if (runtime.platform === 'darwin') return 'Check that pbcopy is available in your desktop session.';
  if (runtime.platform === 'win32') return 'Check PowerShell (Set-Clipboard) or clip.exe in PATH.';
  if (isWsl(runtime)) return 'Check Windows interoperability (clip.exe in PATH) or a running WSLg clipboard session.';
  return 'Install wl-clipboard for Wayland or xclip/xsel for X11 and use an active graphical session.';
}

export function tryCopyToClipboard(
  text: string,
  runtime: ClipboardEnvironment = clipboardEnvironment(),
  run: ClipboardRunner = (cmd, args, options) => execFileSync(cmd, args, options),
): boolean {
  for (const candidate of getClipboardCandidates(runtime)) {
    try {
      // clip.exe accepts UTF-16LE with a BOM; other utilities receive UTF-8.
      const input = candidate.utf16 ? Buffer.from('\ufeff' + text, 'utf16le') : text;
      run(candidate.cmd, candidate.args, {
        input,
        encoding: 'utf8',
        shell: false,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 2500,
      });
      return true;
    } catch {
      // Missing or inaccessible helper: try the next platform-appropriate one.
    }
  }
  return false;
}

function writeExportFile(baseCwd: string, targetPath: string, content: string): string {
  const resolved = path.resolve(baseCwd, targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
  return resolved;
}

function formatHelpText(): string {
  return `agent-baton v${PACKAGE_VERSION}
Zero-dependency, local-first cross-agent session handoff bridge (Claude Code, Codex, Antigravity, Cursor).

USAGE:
  agent-baton <command> [options]

COMMANDS:
  pack                          Compile git state + journal into .baton/ handoff capsule
    --goal "<text>"             Mission objective for the relay chain
    --next "<text>"             Immediate actionable step for the receiving agent
    --verify "<cmd>"            Suggested manual verification command (never auto-run)
    --from <agent>              Source agent (${AGENT_TARGETS.join('|')})
    --to <agent>                Target agent (${AGENT_TARGETS.join('|')})
    --fact "<text>"             Include verified fact (repeatable)
    --decision "<text>"         Include locked-in decision (repeatable)
    --dead-end "<text>"         Include failed approach not to repeat (repeatable)
    --todo "<text>"             Include open todo item (repeatable)
    --transcript <path>         Extract scrubbed highlights from JSONL/Markdown session log
    --budget <tokens>           Capsule token budget (default: 1200)
    --clear-journal             Clear .baton/journal.jsonl after packing
    --cwd <dir>                 Target workspace directory
    --json                      Emit machine-readable JSON

  resume                        Format latest capsule for target agent + live git drift check
    --to <agent>                Override target agent framing
    --id <hop-id>               Load specific capsule from .baton/runs/<hop-id>.json
    --budget <tokens>           Optional token budget cap for resume prompt
    --copy                      Copy handoff prompt to system clipboard
    --cwd <dir>                 Target workspace directory
    --json                      Emit machine-readable JSON

  log <kind> "<msg>"            Append secret-scrubbed breadcrumb (fact|decision|dead-end|todo)
    --agent <name>              Optional agent name recording the entry
    --cwd <dir>                 Target workspace directory
    (Shorthands: \`agent-baton fact "..."\`, \`decision "..."\`, \`dead-end "..."\`, \`todo "..."\`)

  check                         Verify SHA-256 integrity and detect git drift since packing
    --id <hop-id>               Check specific capsule ID
    --strict                    Exit with code 1 if workspace drift or checksum mismatch exists
    --cwd <dir>                 Target workspace directory
    --json                      Emit machine-readable JSON

  history                       Inspect relay chain and export Timeline HTML / Relay Card SVG
    --html <path>               Write zero-CDN interactive dark-mode Timeline HTML dashboard
    --svg <path>                Write 860x400 dark-theme Relay Card SVG
    --cwd <dir>                 Target workspace directory
    --json                      Emit machine-readable JSON

  mcp                           Start NDJSON stdio JSON-RPC 2.0 MCP server
  skill                         Print or install cross-agent SKILL.md
    --print                     Print bundled SKILL.md to stdout
    --install <target>          Install skill for (${SKILL_INSTALL_TARGETS.join('|')})
    --global                    Install into user home directory instead of workspace

  --demo                        Run built-in 3-hop relay demo (supports --html, --svg, --json)
  --help, -h                    Show this help text
  --version, -v                 Show package version
`;
}

function parsePositiveBudget(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid --budget "${raw}": must be a positive integer.`);
  }
  return parsed;
}

function parseAgentOption(raw: string | undefined, flagName: string): AgentTarget | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!isAgentTarget(normalized)) {
    throw new Error(
      `Invalid ${flagName} "${raw}". Expected one of: ${AGENT_TARGETS.join(', ')}.`,
    );
  }
  return normalized;
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((s: string): void => console.log(s));
  const err = io.stderr ?? ((s: string): void => console.error(s));

  const parsed = parseArgv(argv);
  const subcommand = parsed.positionals[0];

  if (parsed.booleans.has('--version') || parsed.booleans.has('-v')) {
    out(PACKAGE_VERSION);
    return 0;
  }

  if (
    parsed.booleans.has('--help') ||
    parsed.booleans.has('-h') ||
    (!subcommand && !parsed.booleans.has('--demo'))
  ) {
    out(formatHelpText());
    return 0;
  }

  const baseCwd = path.resolve(
    io.cwd ?? getLastFlag(parsed.flags, '--cwd') ?? process.cwd(),
  );
  const jsonMode = parsed.booleans.has('--json');

  try {
    if (parsed.booleans.has('--demo') || subcommand === 'demo') {
      const demoCapsules = getDemoRelayChain();
      const htmlFlag = getLastFlag(parsed.flags, '--html');
      const svgFlag = getLastFlag(parsed.flags, '--svg');

      const htmlPath = htmlFlag
        ? writeExportFile(baseCwd, htmlFlag, renderTimelineHtml(demoCapsules))
        : undefined;
      const svgPath = svgFlag
        ? writeExportFile(baseCwd, svgFlag, renderRelayCardSvg(demoCapsules))
        : undefined;

      if (jsonMode) {
        out(
          JSON.stringify(
            {
              mode: 'demo',
              hops: demoCapsules.length,
              capsules: demoCapsules,
              ...(htmlPath ? { htmlPath } : {}),
              ...(svgPath ? { svgPath } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        out(renderDemoView(demoCapsules, { htmlPath, svgPath }));
      }
      return 0;
    }

    if (subcommand === 'mcp') {
      await startMcpServer({ defaultCwd: baseCwd });
      return 0;
    }

    if (subcommand === 'skill') {
      const installTarget = getLastFlag(parsed.flags, '--install');
      if (installTarget !== undefined) {
        const normalized = installTarget.trim().toLowerCase();
        if (!isSkillInstallTarget(normalized)) {
          throw new Error(
            `Invalid --install target "${installTarget}". Expected one of: ${SKILL_INSTALL_TARGETS.join(', ')}.`,
          );
        }
        const result = installSkill({
          target: normalized,
          cwd: baseCwd,
          global: parsed.booleans.has('--global'),
        });
        if (jsonMode) {
          out(JSON.stringify(result, null, 2));
        } else {
          out(
            `Installed agent-baton skill (${result.target}, ${result.scope}) -> ${result.installedPath}`,
          );
        }
        return 0;
      }

      const md = loadBundledSkillMarkdown();
      out(md.trimEnd());
      return 0;
    }

    // Handle `log <kind> "<msg>"` AND shorthands `fact "<msg>"`, `decision "<msg>"`, `dead-end "<msg>"`, `todo "<msg>"`
    const directKind = subcommand ? parseJournalKind(subcommand) : null;
    if (subcommand === 'log' || directKind !== null) {
      const rawKind =
        directKind !== null ? subcommand : parsed.positionals[1];
      const msgParts =
        directKind !== null
          ? parsed.positionals.slice(1)
          : parsed.positionals.slice(2);

      if (!rawKind) {
        throw new Error(
          'Missing journal kind. Usage: agent-baton log <fact|decision|dead-end|todo> "<message>"',
        );
      }
      const kind = parseJournalKind(rawKind);
      if (!kind) {
        throw new Error(
          `Invalid journal kind "${rawKind}". Expected fact, decision, dead-end, or todo.`,
        );
      }
      const message = msgParts.join(' ').trim();
      if (!message) {
        throw new Error(
          `Missing log message. Usage: agent-baton log ${rawKind} "<message>"`,
        );
      }

      const entry = appendJournalEntry(baseCwd, {
        kind,
        message,
        agent: getLastFlag(parsed.flags, '--agent'),
      });

      if (jsonMode) {
        out(JSON.stringify({ ok: true, entry }, null, 2));
      } else {
        out(`Logged [${entry.kind}] (${entry.id}): ${entry.message}`);
      }
      return 0;
    }

    if (subcommand === 'pack') {
      const fromAgent = parseAgentOption(
        getLastFlag(parsed.flags, '--from'),
        '--from',
      );
      const toAgent = parseAgentOption(
        getLastFlag(parsed.flags, '--to'),
        '--to',
      );
      const budget = parsePositiveBudget(getLastFlag(parsed.flags, '--budget'));

      const capsule = packCapsule({
        cwd: baseCwd,
        goal: getLastFlag(parsed.flags, '--goal'),
        nextStep: getLastFlag(parsed.flags, '--next'),
        verifyCommand: getLastFlag(parsed.flags, '--verify'),
        fromAgent,
        toAgent,
        handoffReason: getLastFlag(parsed.flags, '--reason'),
        facts: getAllFlags(parsed.flags, '--fact'),
        decisions: getAllFlags(parsed.flags, '--decision'),
        deadEnds: getAllFlags(parsed.flags, '--dead-end', '--dead_end'),
        todos: getAllFlags(parsed.flags, '--todo'),
        transcriptPath: getLastFlag(parsed.flags, '--transcript'),
        budget,
        clearJournal: parsed.booleans.has('--clear-journal'),
      });

      const savedMdPath = path.resolve(baseCwd, '.baton', 'latest.md');
      if (jsonMode) {
        out(JSON.stringify(capsule, null, 2));
      } else {
        out(renderPackView(capsule, { savedPath: savedMdPath }));
      }
      return 0;
    }

    if (subcommand === 'resume') {
      const id = getLastFlag(parsed.flags, '--id');
      const capsule = id
        ? loadCapsuleById(baseCwd, id)
        : loadLatestCapsule(baseCwd);

      if (!capsule) {
        throw new Error(
          id
            ? `Capsule "${id}" not found in .baton/runs/.`
            : 'No baton capsule found in .baton/latest.json. Run `agent-baton pack` first.',
        );
      }

      const toOverride = parseAgentOption(
        getLastFlag(parsed.flags, '--to'),
        '--to',
      );
      const targetAgent = toOverride ?? capsule.toAgent;
      const budget = parsePositiveBudget(getLastFlag(parsed.flags, '--budget'));
      const drift = checkGitDrift(baseCwd, capsule);
      const prompt = formatResumePrompt(capsule, targetAgent, drift, budget);

      const copyAttempted = parsed.booleans.has('--copy');
      const copied = copyAttempted ? tryCopyToClipboard(prompt) : false;
      if (copyAttempted && !copied) {
        err(`Clipboard copy failed. ${clipboardFallbackHint(clipboardEnvironment())} Copy the printed prompt manually.`);
      }

      if (jsonMode) {
        out(
          JSON.stringify(
            {
              capsule,
              targetAgent,
              drift,
              copied,
              prompt,
            },
            null,
            2,
          ),
        );
      } else {
        out(
          renderResumeView(capsule, prompt, {
            drift,
            copyAttempted,
            copied,
          }),
        );
      }
      return 0;
    }

    if (subcommand === 'check') {
      const id = getLastFlag(parsed.flags, '--id');
      const capsule = id
        ? loadCapsuleById(baseCwd, id)
        : loadLatestCapsule(baseCwd);

      if (!capsule) {
        throw new Error(
          id
            ? `Capsule "${id}" not found in .baton/runs/.`
            : 'No baton capsule found in .baton/latest.json. Run `agent-baton pack` first.',
        );
      }

      const drift = checkGitDrift(baseCwd, capsule);
      if (jsonMode) {
        out(JSON.stringify(drift, null, 2));
      } else {
        out(renderCheckView(drift));
      }

      if (
        parsed.booleans.has('--strict') &&
        (drift.hasDrift || !drift.checksumValid)
      ) {
        return 1;
      }
      return 0;
    }

    if (subcommand === 'history') {
      const capsules = listCapsules(baseCwd);
      const htmlFlag = getLastFlag(parsed.flags, '--html');
      const svgFlag = getLastFlag(parsed.flags, '--svg');

      const htmlPath = htmlFlag
        ? writeExportFile(baseCwd, htmlFlag, renderTimelineHtml(capsules))
        : undefined;
      const svgPath = svgFlag
        ? writeExportFile(baseCwd, svgFlag, renderRelayCardSvg(capsules))
        : undefined;

      if (jsonMode) {
        out(
          JSON.stringify(
            {
              count: capsules.length,
              capsules,
              ...(htmlPath ? { htmlPath } : {}),
              ...(svgPath ? { svgPath } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        out(renderHistoryView(capsules, { htmlPath, svgPath }));
      }
      return 0;
    }

    throw new Error(
      `Unknown command "${subcommand}". Run \`agent-baton --help\` for available commands.`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonMode) {
      err(JSON.stringify({ ok: false, error: message }));
    } else {
      err(`Error: ${message}`);
    }
    return 1;
  }
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const invokedPath = fs.realpathSync(path.resolve(entryArg));
    return selfPath === invokedPath;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
