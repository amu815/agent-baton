import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  extractTranscriptHighlights,
  extractTranscriptReport,
} from '../transcripts/extract.js';
import {
  appendJournalEntry,
  clearJournal,
  computeCapsuleChecksum,
  listCapsules,
  loadCapsuleById,
  loadLatestCapsule,
  readJournal,
  saveCapsule,
  validateSafeId,
} from '../store/storage.js';
import { getDemoRelayChain } from '../demo/fixtures.js';
import { packCapsule } from '../capsule/pack.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-test-store-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('transcripts: JSONL and Markdown highlight extraction with scrubbing', () => {
  it('extracts prompts, errors, and takeaways from Claude/Codex JSONL while scrubbing secrets', () => {
    withTempDir((dir) => {
      const syntheticToken = ['gh', 'p_', 'TranscriptLeakToken1234567890abcd'].join('');
      const syntheticPath = [
        '',
        ['U', 's', 'e', 'r', 's'].join(''),
        'engineer1',
        'repo',
        'server.ts',
      ].join('/');

      const jsonlLines = [
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: `Fix intermittent 401 failure in ${syntheticPath}`,
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_result',
                is_error: true,
                content: `Error: upstream push rejected token ${syntheticToken} with status 429`,
              },
            ],
          },
        }),
        JSON.stringify({
          role: 'assistant',
          content:
            'Root cause identified: shared digest buffer across async stream handlers.',
        }),
      ];

      const logPath = path.join(dir, 'session.jsonl');
      fs.writeFileSync(logPath, `${jsonlLines.join('\n')}\n`, 'utf8');

      const report = extractTranscriptReport(logPath, 6);
      assert.equal(report.highlights.length, 3);
      assert.ok(report.redactions >= 2);
      const joined = report.highlights.join('\n');
      assert.ok(!joined.includes(syntheticToken));
      assert.ok(!joined.includes('engineer1'));
      assert.ok(joined.includes('~/repo/server.ts'));
      assert.ok(joined.includes('[REDACTED:GITHUB_TOKEN]'));
      assert.ok(report.highlights.some((h) => h.startsWith('Prompt:')));
      assert.ok(report.highlights.some((h) => h.startsWith('Error:')));
      assert.ok(report.highlights.some((h) => h.startsWith('Takeaway:')));
    });
  });

  it('extracts highlights from plain Markdown session logs', () => {
    withTempDir((dir) => {
      const secretKey = ['s', 'k-', 'proj-MarkdownSecretKey1234567890abcd'].join('');
      const mdContent = [
        '# Session Notes',
        'User: Investigate memory spike in worker pool',
        `Error: Worker crashed with API key ${secretKey} on retry`,
        'Decision: Bound queue depth to 1,024 in-flight jobs',
      ].join('\n');

      const mdPath = path.join(dir, 'notes.md');
      fs.writeFileSync(mdPath, mdContent, 'utf8');

      const highlights = extractTranscriptHighlights(mdPath, 5);
      assert.equal(highlights.length, 3);
      assert.ok(!highlights.join('\n').includes(secretKey));
      assert.ok(highlights.join('\n').includes('[REDACTED:OPENAI_KEY]'));
    });
  });
});

describe('storage: journal persistence, path containment, and checksum integrity', () => {
  it('persists scrubbed journal entries and supports clearing', () => {
    withTempDir((dir) => {
      const rawKey = ['wh', 'sec_', 'JournalSecretKey1234567890abcdef'].join('');
      const entry = appendJournalEntry(dir, {
        kind: 'dead_end',
        message: `Do not hardcode ${rawKey} in fixture config`,
        agent: 'claude',
      });

      assert.ok(!entry.message.includes(rawKey));
      assert.ok(entry.message.includes('[REDACTED:STRIPE_KEY]'));

      const rawDisk = fs.readFileSync(
        path.join(dir, '.baton', 'journal.jsonl'),
        'utf8',
      );
      assert.ok(!rawDisk.includes(rawKey));

      const entries = readJournal(dir);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.kind, 'dead_end');

      clearJournal(dir);
      assert.deepEqual(readJournal(dir), []);
    });
  });

  it('rejects path traversal IDs and symlinked .baton directories', () => {
    for (const unsafeId of [
      '../escape',
      '../../etc/passwd',
      'nested/id',
      'nested\\id',
      '.hidden',
      '',
    ]) {
      assert.throws(() => validateSafeId(unsafeId), /Invalid capsule identifier/);
    }

    withTempDir((dir) => {
      assert.throws(
        () => loadCapsuleById(dir, '../outside'),
        /Invalid capsule identifier/,
      );

      // Symlink escape guard
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-outside-'));
      try {
        const symlinkBaton = path.join(dir, '.baton');
        fs.symlinkSync(outsideDir, symlinkBaton);

        assert.throws(
          () =>
            appendJournalEntry(dir, {
              kind: 'fact',
              message: 'Should refuse symlinked .baton',
            }),
          /Security violation: refusing to follow symbolic link/,
        );
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  });

  it('saves, lists, and verifies deterministic SHA-256 capsule checksums', () => {
    withTempDir((dir) => {
      const chain = getDemoRelayChain();
      for (const cap of chain) {
        assert.equal(computeCapsuleChecksum(cap), cap.checksum);
        saveCapsule(dir, cap);
      }

      const latest = loadLatestCapsule(dir);
      assert.equal(latest?.id, chain[2]?.id);

      const hop1 = loadCapsuleById(dir, chain[0]!.id);
      assert.equal(hop1?.hopNumber, 1);

      const listed = listCapsules(dir);
      assert.equal(listed.length, 3);
      assert.deepEqual(
        listed.map((c) => c.hopNumber),
        [1, 2, 3],
      );
    });
  });
});

describe('transcripts: opt-in agent session extractors (Cursor, Windsurf, Cline, OpenCode) (#1)', () => {
  const makeSecret = (suffix: string): string =>
    ['gh', 'p_', `Synthetic${suffix}TranscriptToken12345678`].join('');
  const homePrefix = ['', ['U', 's', 'e', 'r', 's'].join(''), 'alice-work'].join('/');

  it('parses Cursor bubble exports with numeric message types and tool errors', () => {
    withTempDir((dir) => {
      const secret = makeSecret('Cursor');
      const bubbles = [
        {
          type: 1,
          text: `Fix token refresh loop in ${homePrefix}/app/auth.ts using key ${secret}`,
        },
        { type: 2, text: 'Inspecting refresh call sites.' },
        {
          type: 2,
          content: [
            {
              type: 'tool_result',
              is_error: true,
              content: 'Error: EACCES permission denied reading secrets.env',
            },
          ],
        },
        {
          type: 2,
          text: 'Conclusion: cached access token expiry and verified 14 tests pass.',
        },
      ];
      const filePath = path.join(dir, 'chat-export.json');
      fs.writeFileSync(filePath, JSON.stringify(bubbles, null, 2), 'utf8');

      const report = extractTranscriptReport(filePath, 8);
      const joined = report.highlights.join('\n');
      assert.ok(!joined.includes(secret));
      assert.ok(!joined.includes('alice-work'));
      assert.ok(joined.includes('[REDACTED:GITHUB_TOKEN]'));
      assert.ok(report.highlights.some((h) => h.startsWith('Prompt:')));
      assert.ok(report.highlights.some((h) => h.startsWith('Error:') && h.includes('EACCES')));
      assert.ok(report.highlights.some((h) => h.startsWith('Takeaway:') && h.includes('Conclusion:')));

      // Explicit opt-in format override also works via TranscriptExtractionOptions.
      const explicit = extractTranscriptReport(filePath, 8, { format: 'cursor' });
      assert.deepEqual(explicit.highlights, report.highlights);
    });
  });

  it('parses Windsurf Cascade JSONL exports with userMessage, stepType, and tool failures', () => {
    withTempDir((dir) => {
      const secret = makeSecret('Windsurf');
      const lines = [
        JSON.stringify({ userMessage: 'Prevent duplicate invoice charges on retry' }),
        JSON.stringify({
          stepType: 'TOOL_EXECUTION_OUTPUT',
          output: `npm test failed: upstream rejected credential ${secret} (401)`,
        }),
        JSON.stringify({
          stepType: 'PLANNER_RESPONSE',
          output: 'Root cause fixed: persist idempotency key before calling gateway.',
        }),
      ];
      const filePath = path.join(dir, 'cascade-session.jsonl');
      fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');

      const report = extractTranscriptReport(filePath, 8);
      const joined = report.highlights.join('\n');
      assert.ok(!joined.includes(secret));
      assert.ok(joined.includes('[REDACTED:GITHUB_TOKEN]'));
      assert.ok(report.highlights.some((h) => h.startsWith('Prompt:') && h.includes('duplicate invoice')));
      assert.ok(report.highlights.some((h) => h.startsWith('Error:')));
      assert.ok(report.highlights.some((h) => h.startsWith('Takeaway:') && h.includes('Root cause fixed')));
    });
  });

  it('parses Cline ui_messages exports skipping partial rows and non-error tool noise', () => {
    withTempDir((dir) => {
      const secret = makeSecret('Cline');
      const uiMessages = [
        { ts: 1, type: 'say', say: 'task', text: 'Fix webhook signature mismatch on checkout' },
        { ts: 2, type: 'say', say: 'text', text: 'PARTIAL_FRAGMENT_SHOULD_NOT_APPEAR', partial: true },
        { ts: 3, type: 'ask', ask: 'tool', text: 'Run bash command?' },
        {
          ts: 4,
          type: 'say',
          say: 'command_output',
          text: 'Everything succeeded cleanly with zero warnings',
        },
        {
          ts: 5,
          type: 'say',
          say: 'api_req_failed',
          text: `Request failed with 429 rate limit using token ${secret}`,
        },
        {
          ts: 6,
          type: 'say',
          say: 'completion_result',
          text: 'Resolved signature mismatch by reading raw request body bytes; verified in tests.',
        },
      ];
      const filePath = path.join(dir, 'ui_messages.json');
      fs.writeFileSync(filePath, JSON.stringify(uiMessages, null, 2), 'utf8');

      const report = extractTranscriptReport(filePath, 8);
      const joined = report.highlights.join('\n');
      assert.ok(!joined.includes('PARTIAL_FRAGMENT_SHOULD_NOT_APPEAR'));
      assert.ok(!joined.includes('Everything succeeded cleanly'));
      assert.ok(!joined.includes('Run bash command?'));
      assert.ok(!joined.includes(secret));
      assert.ok(report.highlights.some((h) => h.startsWith('Prompt:') && h.includes('webhook signature')));
      assert.ok(report.highlights.some((h) => h.startsWith('Error:') && h.includes('429')));
      assert.ok(report.highlights.some((h) => h.startsWith('Takeaway:') && h.includes('Resolved signature')));

      // Explicit opt-in parser also works for files with neutral names.
      const neutralPath = path.join(dir, 'neutral-session.log');
      fs.writeFileSync(neutralPath, JSON.stringify(uiMessages), 'utf8');
      const explicit = extractTranscriptReport(neutralPath, 8, { format: 'cline' });
      assert.deepEqual(explicit.highlights, report.highlights);
    });
  });

  it('parses OpenCode { info, parts } exports capturing tool failures and skipping tool noise/reasoning', () => {
    withTempDir((dir) => {
      const secret = makeSecret('OpenCode');
      const messages = [
        {
          info: { role: 'user' },
          parts: [{ type: 'text', text: `Add rate limiter to /login (debug key ${secret})` }],
        },
        {
          info: { role: 'assistant' },
          parts: [
            { type: 'reasoning', text: 'PRIVATE_REASONING_CHAIN_SHOULD_NOT_APPEAR' },
            {
              type: 'tool',
              tool: 'bash',
              state: { status: 'error', error: 'ToolError: ECONNREFUSED connecting to test redis' },
            },
          ],
        },
        {
          info: { role: 'assistant' },
          parts: [
            {
              type: 'tool',
              tool: 'read',
              state: { status: 'completed', output: 'large successful file dump contents' },
            },
            { type: 'text', text: 'Conclusion: added sliding-window limiter and verified 429 responses.' },
          ],
        },
      ];
      const filePath = path.join(dir, 'session-export.json');
      fs.writeFileSync(filePath, JSON.stringify(messages, null, 2), 'utf8');

      const report = extractTranscriptReport(filePath, 8);
      const joined = report.highlights.join('\n');
      assert.ok(!joined.includes(secret));
      assert.ok(!joined.includes('PRIVATE_REASONING_CHAIN_SHOULD_NOT_APPEAR'));
      assert.ok(!joined.includes('large successful file dump contents'));
      assert.ok(report.highlights.some((h) => h.startsWith('Prompt:') && h.includes('rate limiter')));
      assert.ok(report.highlights.some((h) => h.startsWith('Error:') && h.includes('ECONNREFUSED')));
      assert.ok(report.highlights.some((h) => h.startsWith('Takeaway:') && h.includes('Conclusion:')));

      // End-to-end via packCapsule transcriptPath (`agent-baton pack --transcript`).
      const capsule = packCapsule({
        cwd: dir,
        transcriptPath: path.basename(filePath),
        goal: 'Add login rate limiter',
      });
      assert.ok(capsule.transcriptHighlights.length > 0);
      const packedJoined = capsule.transcriptHighlights.join('\n');
      assert.ok(!packedJoined.includes(secret));
      assert.ok(packedJoined.includes('[REDACTED:GITHUB_TOKEN]'));
    });
  });
});
