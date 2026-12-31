<p align="center">
  <img src="assets/social-preview.png" alt="agent-baton — Switch AI coding agents mid-task without losing context" width="100%" />
</p>

<h1 align="center">agent-baton</h1>

<p align="center">
  <strong>Switch AI coding agents mid-task without losing context — zero runtime dependencies, 100% local.</strong><br/>
  Pack live Git state, verified facts, locked-in decisions, and <strong>do-not-repeat dead-ends</strong> into secret-redacted, token-budgeted, SHA-256 checksummed handoff capsules across <strong>Claude Code</strong>, <strong>OpenAI Codex</strong>, <strong>Antigravity</strong>, <strong>Cursor</strong>, and <strong>Windsurf</strong>.
</p>

<p align="center">
  <a href="README.ja.md">日本語 README</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#mcp-server-configuration-agent-baton-mcp">MCP Server</a> ·
  <a href="#cross-agent-skillmd-installation">Skill</a> ·
  <a href="#security--privacy-design">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/dependencies-0-10b981?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/node-%3E%3D18.18-38bdf8?style=flat-square" alt="Node.js 18.18+" />
  <img src="https://img.shields.io/badge/offline-100%25%20local-6366f1?style=flat-square" alt="100% Local" />
  <img src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square" alt="MIT License" />
</p>

---

<p align="center">
  <img src="assets/relay-card.svg" alt="agent-baton 3-hop session relay card" width="100%" />
</p>

When a coding agent hits a rate limit, fills its context window, or hands off a tricky investigation to a specialist agent, raw chat transcripts waste tens of thousands of tokens—and worse, the next agent repeats the exact same failed dead-ends.

`agent-baton` compiles your live Git workspace state, verified facts, locked-in decisions, **do-not-repeat dead-ends**, project invariants (`AGENTS.md` / `CLAUDE.md`), and immediate next step into a **secret-redacted, token-budgeted, SHA-256 checksummed handoff capsule** stored locally in `.baton/`.

---

## Key Capabilities

- **Priority-Tiered Token Budgeter**: Compresses 30k–50k raw session contexts into ~1,000-token capsules while guaranteeing `Goal -> Dead-Ends -> Verified Facts & Decisions -> Touched Files -> Invariants -> Compact Diffs` priority ordering.
- **Automatic Secret & Path Scrubbing**: Redacts cloud access keys, LLM API keys, VCS tokens, billing keys, Bearer headers, PEM private keys, database URLs with passwords, inline secret assignments, and local workstation home paths (`~/...`) before writing to disk.
- **Live Git Drift & Tamper Detection**: `agent-baton check` and `agent-baton resume` compare current `HEAD`, branch, and dirty file stats against the capsule snapshot (plus SHA-256 integrity) without ever auto-executing verification commands.
- **Interactive Zero-CDN Timeline HTML & SVG Relay Card**: Export multi-hop relays (`--html`, `--svg`) for PR reviews and team handoffs with zero external network assets.
- **Built-in MCP Server & Cross-Agent Skill**: Native NDJSON stdio JSON-RPC 2.0 MCP server (`agent-baton mcp`) and one-command `SKILL.md` installer for Claude Code, Codex, Antigravity, and Cursor.
- **Zero Runtime Dependencies**: Built strictly on Node.js `>= 18.18.0` built-ins (`node:*`).

---

## Quick Start

Try the built-in 3-hop relay demo (`claude -> codex -> antigravity`) right away:

```bash
npx agent-baton --demo --html baton-timeline.html --svg relay-card.svg
```

*(Before npm publication, run directly via `npx github:amu815/agent-baton --demo` or clone and build from source.)*

### Everyday Multi-Agent Workflow

```bash
# 1. Log high-signal breadcrumbs during an active investigation
npx agent-baton dead-end "DO NOT re-serialize req.body with JSON.stringify — breaks HMAC digest"
npx agent-baton fact "Shared scratch buffer in src/webhooks/verify.ts races under parallel bursts"
npx agent-baton decision "Use per-request crypto.createHmac + atomic post-digest nonce reservation"

# 2. Pack a token-budgeted, secret-scrubbed capsule before switching agents
npx agent-baton pack \
  --from claude \
  --to codex \
  --goal "Eliminate concurrent 401 webhook signature failures" \
  --next "Implement compareAndReserveNonce and add 6 parallel burst tests" \
  --verify "npm test" \
  --budget 1200 \
  --clear-journal

# 3. Verify workspace drift & resume in the receiving agent
npx agent-baton check
npx agent-baton resume --to codex --copy

# 4. Inspect full multi-hop relay history and export interactive dashboard
npx agent-baton history --html baton-timeline.html

# 5. Generate a GitHub PR description summarizing the whole relay chain (.baton/runs/)
npx agent-baton pr-summary --out pr-body.md
# Or use it directly with GitHub CLI:
gh pr create --title "My PR" --body-file pr-body.md
```

---

## MCP Server Configuration (`agent-baton mcp`)

Add `agent-baton` to Claude Code, Codex, Cursor, or Antigravity MCP settings:

```json
{
  "mcpServers": {
    "agent-baton": {
      "command": "npx",
      "args": ["-y", "agent-baton", "mcp"]
    }
  }
}
```

Or in `~/.codex/config.toml` (OpenAI Codex CLI):

```toml
[mcp_servers.agent-baton]
command = "npx"
args = ["-y", "agent-baton", "mcp"]
```

Exposed MCP tools:
| Tool | Description |
| :--- | :--- |
| `baton_log` | Record a secret-scrubbed `fact`, `decision`, `dead_end`, or `todo` into `.baton/journal.jsonl`. |
| `baton_pack` | Compile Git snapshot, journal breadcrumbs, invariants, and diff hunks into `.baton/latest.{json,md}`. |
| `baton_resume` | Format the latest (or `--id`) capsule for a target agent with live read-only Git drift detection. |
| `baton_history` | List chained relay hops (`hopNumber`, `parentId`, compression metrics, SHA-256 checksums). |

---

## Cross-Agent `SKILL.md` Installation

Install the cross-agent handoff protocol into your workspace (or pass `--global` for user-wide installation):

```bash
npx agent-baton skill --install claude
npx agent-baton skill --install codex
npx agent-baton skill --install antigravity
npx agent-baton skill --install cursor
```

---

## Programmatic TypeScript / ESM API

```ts
import {
  appendJournalEntry,
  packCapsule,
  checkGitDrift,
  formatResumePrompt,
} from 'agent-baton';

appendJournalEntry(process.cwd(), {
  kind: 'dead_end',
  message: 'Avoid widening replay tolerance window beyond 300s.',
});

const capsule = packCapsule({
  fromAgent: 'claude',
  toAgent: 'codex',
  goal: 'Fix concurrent webhook verification race',
  nextStep: 'Add atomic nonce reservation tests',
  budget: 1200,
});

const drift = checkGitDrift(process.cwd(), capsule);
const prompt = formatResumePrompt(capsule, 'codex', drift);
console.log(prompt);
```

---

## Security & Privacy Design

- **100% Local & Offline**: Zero telemetry, zero cloud uploads, zero external CDN requests in HTML/SVG exports.
- **No Shell Interpolation**: `git` and clipboard helpers execute strictly with `execFileSync(..., { shell: false })`.
- **Read-Only Verification Hints**: `verifyCommand` is stored strictly as human/agent documentation and is never auto-executed during `pack`, `resume`, or `check`.
- **Strict `.baton/` Path Containment**: Rejects path traversal identifiers and symbolic link escapes inside `.baton/`.

---

## Related Zero-Dep Tools (Full AI Agent Lifecycle)

- **[`ctx-xray`](https://github.com/amu815/ctx-xray)** — Before turn 1: X-Ray `AGENTS.md`, `CLAUDE.md`, Skills, Hooks & `.mcp.json` for startup token tax, config drift, and hidden Unicode prompt injections.
- **[`mcp-sieve`](https://github.com/amu815/mcp-sieve)** — During turns: Cut MCP tool-schema context bloat by up to 99% with a lazy-loading stdio gateway & tool firewall.
- **`agent-baton`** — Between sessions & models: Pass secret-redacted, token-budgeted handoff capsules without repeating failed dead-ends.
- **[`diff-radar`](https://github.com/amu815/diff-radar)** — Before commit/merge: Review 20-file AI diffs by risk, not alphabet.

## Contributing & License

New transcript adapters (Cursor, Windsurf, Aider, OpenCode, Cline, Zed), redaction patterns, and agent launch formatters are warmly welcomed — see [CONTRIBUTING.md](CONTRIBUTING.md) and our `good first issue` list.

[MIT](./LICENSE) © [amu815](https://github.com/amu815)
