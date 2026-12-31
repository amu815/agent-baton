import * as fs from 'node:fs';
import { estimateTokens } from '../tokens.js';
import { redactSensitiveText } from '../redact/secrets.js';

export interface TranscriptExtractionReport {
  highlights: string[];
  rawTokens: number;
  redactions: number;
  redactedCategories: string[];
}

const MAX_TAIL_BYTES = 512 * 1024;
const ERROR_HINT_RE =
  /\b(?:error|failed|failure|exception|traceback|panic|rate[\s_-]?limit|429|timeout|rejected|enoent|eacces|typeerror|syntaxerror)\b/i;
const TAKEAWAY_HINT_RE =
  /\b(?:root\s+cause|fixed|resolved|verified|decision|next\s+step|dead[- ]?end|takeaway|conclusion|summary)\b/i;

interface RawCandidate {
  kind: 'prompt' | 'error' | 'takeaway';
  text: string;
}

function readTailUtf8(filePath: string): string {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Transcript path is not a regular file: ${filePath}`);
  }
  if (stat.size <= MAX_TAIL_BYTES) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(MAX_TAIL_BYTES);
    fs.readSync(fd, buffer, 0, MAX_TAIL_BYTES, stat.size - MAX_TAIL_BYTES);
    const slice = buffer.toString('utf8');
    const firstNewline = slice.indexOf('\n');
    return firstNewline >= 0 ? slice.slice(firstNewline + 1) : slice;
  } finally {
    fs.closeSync(fd);
  }
}

function compactOneLine(raw: string, maxChars = 190): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 3).trimEnd()}...`;
}

function extractTextFromContentField(content: unknown): {
  texts: string[];
  errors: string[];
} {
  const texts: string[] = [];
  const errors: string[] = [];

  if (typeof content === 'string') {
    texts.push(content);
    return { texts, errors };
  }

  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        texts.push(part);
        continue;
      }
      if (!part || typeof part !== 'object') {
        continue;
      }
      const rec = part as Record<string, unknown>;
      const partText =
        typeof rec['text'] === 'string'
          ? rec['text']
          : typeof rec['content'] === 'string'
            ? rec['content']
            : typeof rec['output'] === 'string'
              ? rec['output']
              : '';
      if (!partText) {
        continue;
      }
      if (rec['is_error'] === true || rec['type'] === 'error') {
        errors.push(partText);
      } else {
        texts.push(partText);
      }
    }
  }

  return { texts, errors };
}

function parseJsonlCandidates(lines: string[]): RawCandidate[] {
  const candidates: RawCandidate[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const msgObj =
        obj['message'] && typeof obj['message'] === 'object'
          ? (obj['message'] as Record<string, unknown>)
          : obj;

      const role =
        typeof msgObj['role'] === 'string'
          ? msgObj['role']
          : typeof obj['type'] === 'string'
            ? obj['type']
            : '';

      if (typeof obj['error'] === 'string' && obj['error'].trim()) {
        candidates.push({ kind: 'error', text: obj['error'] });
      } else if (
        obj['error'] &&
        typeof obj['error'] === 'object' &&
        typeof (obj['error'] as Record<string, unknown>)['message'] === 'string'
      ) {
        candidates.push({
          kind: 'error',
          text: String((obj['error'] as Record<string, unknown>)['message']),
        });
      }

      const contentField = msgObj['content'] ?? obj['content'] ?? obj['text'];
      const { texts, errors } = extractTextFromContentField(contentField);

      for (const err of errors) {
        candidates.push({ kind: 'error', text: err });
      }

      for (const txt of texts) {
        if (!txt.trim()) {
          continue;
        }
        if (ERROR_HINT_RE.test(txt) && role !== 'user' && role !== 'human') {
          candidates.push({ kind: 'error', text: txt });
        } else if (role === 'user' || role === 'human') {
          candidates.push({ kind: 'prompt', text: txt });
        } else if (role === 'assistant' || role === 'model') {
          candidates.push({ kind: 'takeaway', text: txt });
        } else if (TAKEAWAY_HINT_RE.test(txt)) {
          candidates.push({ kind: 'takeaway', text: txt });
        }
      }
    } catch {
      // Fall back for non-JSON lines
    }
  }

  return candidates;
}

function parseMarkdownOrTextCandidates(lines: string[]): RawCandidate[] {
  const candidates: RawCandidate[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```')) {
      continue;
    }

    const promptMatch =
      /^(?:User|Human|Prompt|>>?)\s*[:>-]?\s+(.+)$/i.exec(trimmed);
    if (promptMatch?.[1]) {
      candidates.push({ kind: 'prompt', text: promptMatch[1] });
      continue;
    }

    if (ERROR_HINT_RE.test(trimmed)) {
      candidates.push({
        kind: 'error',
        text: trimmed.replace(/^[-*]\s+/, ''),
      });
      continue;
    }

    const assistantMatch =
      /^(?:Assistant|Agent|Claude|Codex|Takeaway|Root\s+cause|Decision|Next(?:\s+step)?)\s*:\s+(.+)$/i.exec(
        trimmed,
      );
    if (assistantMatch?.[1]) {
      candidates.push({ kind: 'takeaway', text: assistantMatch[1] });
      continue;
    }

    if (TAKEAWAY_HINT_RE.test(trimmed)) {
      candidates.push({
        kind: 'takeaway',
        text: trimmed.replace(/^[-*#]+\s+/, ''),
      });
    }
  }

  return candidates;
}

export type AgentTranscriptFormat =
  | 'auto'
  | 'generic'
  | 'cursor'
  | 'windsurf'
  | 'cline'
  | 'opencode';

export interface TranscriptExtractionOptions {
  /**
   * Opt-in session export parser. 'auto' (default) only activates one of the
   * specialized parsers when strong format markers or a matching filename is
   * present, so Claude/Codex JSONL and Markdown logs behave as before.
   */
  format?: AgentTranscriptFormat;
}

type SpecializedAgentFormat = Exclude<AgentTranscriptFormat, 'auto' | 'generic'>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pushCandidate(
  out: RawCandidate[],
  kind: RawCandidate['kind'],
  value: unknown,
): void {
  if (typeof value === 'string' && value.trim()) {
    out.push({ kind, text: value });
  } else if (value && typeof value === 'object') {
    const msg = asRecord(value)?.['message'];
    if (typeof msg === 'string' && msg.trim()) {
      out.push({ kind, text: msg });
    }
  }
}

function collectJsonRoots(
  rawContent: string,
  nonEmptyLines: string[],
  filePath: string,
): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  const trimmed = rawContent.trim();

  const collectFromParsed = (parsed: unknown): void => {
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const rec = asRecord(item);
        if (rec) records.push(rec);
      }
      return;
    }
    const root = asRecord(parsed);
    if (!root) {
      return;
    }
    // Single message envelope (e.g. OpenCode { info, parts })
    if (root['info'] && Array.isArray(root['parts'])) {
      records.push(root);
      return;
    }
    const containers = [
      'messages',
      'conversation',
      'history',
      'ui_messages',
      'steps',
      'trajectory',
      'events',
      'records',
    ];
    let foundContainer = false;
    for (const key of containers) {
      if (Array.isArray(root[key])) {
        foundContainer = true;
        collectFromParsed(root[key]);
      }
    }
    for (const nestedKey of ['composerData', 'composer', 'session', 'data', 'state']) {
      const nested = asRecord(root[nestedKey]);
      if (nested) {
        for (const key of containers) {
          if (Array.isArray(nested[key])) {
            foundContainer = true;
            collectFromParsed(nested[key]);
          }
        }
      }
    }
    if (!foundContainer) {
      records.push(root);
    }
  };

  // Try parsing whole-document JSON exports (.json files or JSON arrays).
  if (
    filePath.toLowerCase().endsWith('.json') ||
    trimmed.startsWith('[') ||
    (trimmed.startsWith('{') && !trimmed.slice(1).includes('\n{'))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      collectFromParsed(parsed);
      if (records.length > 0) {
        return records;
      }
    } catch {
      // Fall through to line-by-line JSONL parsing
    }
  }

  for (const line of nonEmptyLines) {
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith('{') && !trimmedLine.startsWith('[')) {
      continue;
    }
    try {
      collectFromParsed(JSON.parse(trimmedLine));
    } catch {
      // Skip malformed/truncated lines
    }
  }
  return records;
}

function extractToolOrTextCandidates(
  content: unknown,
  role: string,
  out: RawCandidate[],
): void {
  if (typeof content === 'string') {
    if (!content.trim()) return;
    if (role === 'user' || role === 'human') {
      out.push({ kind: 'prompt', text: content });
    } else if (ERROR_HINT_RE.test(content)) {
      out.push({ kind: 'error', text: content });
    } else {
      out.push({ kind: 'takeaway', text: content });
    }
    return;
  }
  if (!Array.isArray(content)) {
    return;
  }
  for (const part of content) {
    const rec = asRecord(part);
    if (!rec) {
      if (typeof part === 'string' && part.trim()) {
        extractToolOrTextCandidates(part, role, out);
      }
      continue;
    }
    const partType = typeof rec['type'] === 'string' ? rec['type'] : '';
    const isToolResult =
      partType === 'tool_result' ||
      partType === 'tool' ||
      rec['tool_use_id'] !== undefined ||
      role === 'tool';
    const textValue =
      typeof rec['text'] === 'string'
        ? rec['text']
        : rec['content'];
    if (isToolResult) {
      const failed =
        rec['is_error'] === true ||
        rec['status'] === 'error' ||
        ERROR_HINT_RE.test(
          typeof textValue === 'string'
            ? textValue
            : JSON.stringify(textValue ?? ''),
        );
      if (failed) {
        const errText =
          typeof textValue === 'string'
            ? textValue
            : JSON.stringify(textValue ?? 'Tool call failed');
        out.push({ kind: 'error', text: errText });
      }
      continue;
    }
    if (typeof textValue === 'string' && textValue.trim()) {
      if (role === 'user' || role === 'human') {
        out.push({ kind: 'prompt', text: textValue });
      } else {
        out.push({ kind: 'takeaway', text: textValue });
      }
    }
  }
}

function parseCursorRecords(
  records: Array<Record<string, unknown>>,
): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const rec of records) {
    const roleField = typeof rec['role'] === 'string' ? rec['role'].toLowerCase() : '';
    const bubbleType = typeof rec['type'] === 'number' ? rec['type'] : null;
    const strType = typeof rec['type'] === 'string' ? rec['type'].toLowerCase() : '';

    // Cursor composer bubble exports use numeric type: 1 = user, 2 = AI
    const isUser =
      roleField === 'user' ||
      roleField === 'human' ||
      bubbleType === 1 ||
      strType === 'user' ||
      strType === 'user_message';

    // Tool errors inside Cursor bubble toolCallResults / error fields
    pushCandidate(out, 'error', rec['error'] ?? rec['errorMessage']);
    for (const listKey of ['toolCallResults', 'toolResults', 'toolCalls']) {
      const list = rec[listKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const tool = asRecord(item);
        if (!tool) continue;
        if (tool['status'] === 'error' || tool['is_error'] === true || tool['error']) {
          pushCandidate(
            out,
            'error',
            tool['error'] ?? tool['message'] ?? tool['result'] ?? tool['output'] ?? tool['content'],
          );
        }
      }
    }

    const textField =
      typeof rec['text'] === 'string'
        ? rec['text']
        : typeof rec['markdown'] === 'string'
          ? rec['markdown']
          : typeof rec['bubbleText'] === 'string'
            ? rec['bubbleText']
            : undefined;

    if (textField && textField.trim()) {
      if (isUser) {
        out.push({ kind: 'prompt', text: textField });
      } else if (
        bubbleType === 2 ||
        roleField === 'assistant' ||
        strType === 'assistant' ||
        strType === 'ai'
      ) {
        if (ERROR_HINT_RE.test(textField) && textField.length < 400) {
          out.push({ kind: 'error', text: textField });
        } else {
          out.push({ kind: 'takeaway', text: textField });
        }
      } else {
        out.push({ kind: 'takeaway', text: textField });
      }
    } else if (rec['content'] !== undefined) {
      extractToolOrTextCandidates(
        rec['content'],
        isUser ? 'user' : roleField || 'assistant',
        out,
      );
    }
  }
  return out;
}

function parseWindsurfRecords(
  records: Array<Record<string, unknown>>,
): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const rec of records) {
    const rawKind = String(
      rec['type'] ?? rec['stepType'] ?? rec['step_type'] ?? rec['kind'] ?? '',
    ).toLowerCase();
    const role = String(rec['role'] ?? '').toLowerCase();

    if (rec['error'] !== undefined) {
      pushCandidate(out, 'error', rec['error']);
    }
    if (rec['errorMessage'] !== undefined) {
      pushCandidate(out, 'error', rec['errorMessage']);
    }

    const isUserStep =
      role === 'user' ||
      role === 'human' ||
      typeof rec['userMessage'] === 'string' ||
      rawKind.includes('user_input') ||
      rawKind.includes('user_message') ||
      rawKind.includes('user_prompt');

    const textField =
      typeof rec['userMessage'] === 'string'
        ? rec['userMessage']
        : typeof rec['text'] === 'string'
          ? rec['text']
          : undefined;

    if (textField) {
      out.push({ kind: isUserStep ? 'prompt' : 'takeaway', text: textField });
    }

    if (rec['content'] !== undefined) {
      extractToolOrTextCandidates(
        rec['content'],
        isUserStep ? 'user' : role || 'assistant',
        out,
      );
    }

    // Tool execution / command output steps (Windsurf trajectory)
    const isToolStep =
      role === 'tool' ||
      rawKind.includes('tool') ||
      rawKind.includes('command_output') ||
      rawKind.includes('execution_output');
    if (isToolStep) {
      const outText =
        typeof rec['output'] === 'string'
          ? rec['output']
          : typeof rec['body'] === 'string'
            ? rec['body']
            : typeof rec['result'] === 'string'
              ? rec['result']
              : typeof rec['content'] === 'string'
                ? rec['content']
                : '';
      if (
        outText &&
        (rec['status'] === 'error' ||
          rec['is_error'] === true ||
          rec['success'] === false ||
          ERROR_HINT_RE.test(outText))
      ) {
        out.push({ kind: 'error', text: outText });
      }
    } else if (!textField && typeof rec['output'] === 'string' && rec['output'].trim()) {
      const outText = rec['output'];
      if (ERROR_HINT_RE.test(outText)) {
        out.push({ kind: 'error', text: outText });
      } else if (role === 'assistant' || rawKind.includes('planner') || rawKind.includes('assistant')) {
        out.push({ kind: 'takeaway', text: outText });
      }
    }
  }
  return out;
}

function parseClineRecords(
  records: Array<Record<string, unknown>>,
): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const rec of records) {
    // Skip streaming partial UI rows — they duplicate the completed message.
    if (rec['partial'] === true) {
      continue;
    }

    const type = typeof rec['type'] === 'string' ? rec['type'] : '';
    const text = typeof rec['text'] === 'string' ? rec['text'] : '';

    if (type === 'say') {
      const say = typeof rec['say'] === 'string' ? rec['say'] : '';
      if ((say === 'user_feedback' || say === 'task') && text) {
        out.push({ kind: 'prompt', text });
      } else if (say === 'api_req_failed' || say === 'error') {
        pushCandidate(out, 'error', text || rec['error'] || 'Cline API request failed');
      } else if ((say === 'completion_result' || say === 'text') && text) {
        out.push({ kind: 'takeaway', text });
      } else if ((say === 'command_output' || say === 'tool') && text && ERROR_HINT_RE.test(text)) {
        out.push({ kind: 'error', text });
      }
      continue;
    }

    if (type === 'ask') {
      // Permission prompts and follow-up buttons are UI noise, not task context.
      continue;
    }

    if (rec['error'] !== undefined) {
      pushCandidate(out, 'error', rec['error']);
    }

    const role = typeof rec['role'] === 'string' ? rec['role'].toLowerCase() : '';
    if (role === 'user' || role === 'human' || role === 'assistant' || role === 'tool') {
      extractToolOrTextCandidates(rec['content'] ?? rec['text'], role, out);
    } else if (text) {
      if (ERROR_HINT_RE.test(text)) {
        out.push({ kind: 'error', text });
      } else if (TAKEAWAY_HINT_RE.test(text)) {
        out.push({ kind: 'takeaway', text });
      }
    }
  }
  return out;
}

function parseOpenCodeRecords(
  records: Array<Record<string, unknown>>,
): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const rec of records) {
    const info = asRecord(rec['info']);
    const role = String(
      (info && info['role']) ?? rec['role'] ?? '',
    ).toLowerCase();
    const isUser = role === 'user' || role === 'human';

    if (rec['error'] !== undefined && !Array.isArray(rec['parts'])) {
      pushCandidate(out, 'error', rec['error']);
    }

    const parts = Array.isArray(rec['parts'])
      ? rec['parts']
      : Array.isArray(rec['content'])
        ? rec['content']
        : null;

    if (!parts) {
      if (typeof rec['text'] === 'string' && rec['text'].trim()) {
        out.push({
          kind: isUser ? 'prompt' : ERROR_HINT_RE.test(rec['text']) ? 'error' : 'takeaway',
          text: rec['text'],
        });
      }
      continue;
    }

    for (const rawPart of parts) {
      const part = asRecord(rawPart);
      if (!part) continue;
      const partType = typeof part['type'] === 'string' ? part['type'] : '';
      const state = asRecord(part['state']);

      // Tool parts in OpenCode carry execution state ({ status, output, error }).
      if (partType === 'tool' || state !== null || partType === 'tool_use' || partType === 'tool_result') {
        const status = state ? String(state['status'] ?? '').toLowerCase() : '';
        const partError = part['error'] ?? (state ? state['error'] : undefined);
        const failed =
          status === 'error' ||
          part['isError'] === true ||
          part['is_error'] === true ||
          Boolean(partError) ||
          (status !== 'completed' && partError !== undefined);

        if (failed) {
          const detail =
            partError ??
            (state ? state['metadata'] && asRecord(state['metadata'])?.['output'] : undefined) ??
            part['text'] ??
            'Tool call failed';
          pushCandidate(out, 'error', detail);
        }
        continue;
      }

      if (partType === 'text' || (!partType && typeof part['text'] === 'string')) {
        const text = part['text'];
        if (typeof text !== 'string' || !text.trim()) continue;
        if (isUser) {
          out.push({ kind: 'prompt', text });
        } else if (partType !== 'reasoning' && part['thinking'] !== true) {
          out.push({ kind: 'takeaway', text });
        }
      }
    }
  }
  return out;
}

function looksLikeClineRecord(rec: Record<string, unknown>): boolean {
  return (
    rec['type'] === 'say' &&
    typeof rec['say'] === 'string' &&
    ('ts' in rec || 'text' in rec)
  );
}

function looksLikeOpenCodeRecord(rec: Record<string, unknown>): boolean {
  if (rec['info'] && Array.isArray(rec['parts'])) return true;
  if (!Array.isArray(rec['parts'])) return false;
  return rec['parts'].some((p) => {
    const part = asRecord(p);
    return Boolean(part && 'state' in part && typeof part['type'] === 'string');
  });
}

function detectFormatFromRecords(
  records: Array<Record<string, unknown>>,
): AgentTranscriptFormat {
  for (const rec of records.slice(0, 12)) {
    if (
      typeof rec['type'] === 'number' &&
      (rec['type'] === 1 || rec['type'] === 2) &&
      ('text' in rec || 'content' in rec)
    ) {
      return 'cursor';
    }
    if (looksLikeClineRecord(rec)) return 'cline';
    if (looksLikeOpenCodeRecord(rec)) return 'opencode';
    if (rec['composerData'] && typeof rec['composerData'] === 'object') {
      return 'cursor';
    }
    if ('stepType' in rec || 'userMessage' in rec) return 'windsurf';
    if (rec['messages'] && Array.isArray(rec['messages'])) {
      const nested = asRecord(rec['messages'][0]);
      if (
        nested &&
        (typeof nested['type'] === 'number') &&
        ('text' in nested || 'content' in nested)
      ) {
        return 'cursor';
      }
    }
  }
  return 'auto';
}

function detectSpecializedFormat(
  filePath: string,
  nonEmptyLines: string[],
): AgentTranscriptFormat {
  const lowerName = filePath.toLowerCase();
  if (lowerName.includes('ui_messages') || lowerName.includes('cline')) {
    return 'cline';
  }
  if (lowerName.includes('opencode')) return 'opencode';
  if (lowerName.includes('windsurf') || lowerName.includes('cascade')) {
    return 'windsurf';
  }
  if (lowerName.includes('cursor') || lowerName.includes('composer')) {
    return 'cursor';
  }

  // Check single-document JSON exports first (pretty-printed or minified).
  const joined = nonEmptyLines.join('\n');
  if (joined.trim().startsWith('{') || joined.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(joined);
      const rootArr = Array.isArray(parsed)
        ? parsed.map(asRecord).filter((r): r is Record<string, unknown> => r !== null)
        : null;
      if (rootArr) {
        const fromArr = detectFormatFromRecords(rootArr);
        if (fromArr !== 'auto') return fromArr;
      }
      const root = asRecord(parsed);
      if (root) {
        const fromRoot = detectFormatFromRecords([root]);
        if (fromRoot !== 'auto') return fromRoot;
      }
    } catch {
      // Not valid whole-document JSON — fall back to line sampling
    }
  }

  const lineRecords: Array<Record<string, unknown>> = [];
  for (const line of nonEmptyLines.slice(0, 25)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const obj = asRecord(JSON.parse(t));
      if (obj) lineRecords.push(obj);
    } catch {
      // Ignore partial lines during sampling
    }
  }
  return detectFormatFromRecords(lineRecords);
}

function extractSpecializedCandidates(
  format: SpecializedAgentFormat,
  rawContent: string,
  nonEmptyLines: string[],
  filePath: string,
): RawCandidate[] {
  const records = collectJsonRoots(rawContent, nonEmptyLines, filePath);
  switch (format) {
    case 'cursor':
      return parseCursorRecords(records);
    case 'windsurf':
      return parseWindsurfRecords(records);
    case 'cline':
      return parseClineRecords(records);
    case 'opencode':
      return parseOpenCodeRecords(records);
  }
}

export function extractTranscriptReport(
  filePath: string,
  maxHighlights = 6,
  options?: TranscriptExtractionOptions,
): TranscriptExtractionReport {
  if (maxHighlights <= 0) {
    return {
      highlights: [],
      rawTokens: 0,
      redactions: 0,
      redactedCategories: [],
    };
  }

  const rawContent = readTailUtf8(filePath);
  const rawTokens = estimateTokens(rawContent);
  const nonEmptyLines = rawContent
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);

  let format: AgentTranscriptFormat = options?.format ?? 'auto';
  if (format === 'auto') {
    const detected = detectSpecializedFormat(filePath, nonEmptyLines);
    format = detected === 'auto' ? 'generic' : detected;
  }

  let rawCandidates: RawCandidate[];
  if (
    format === 'cursor' ||
    format === 'windsurf' ||
    format === 'cline' ||
    format === 'opencode'
  ) {
    rawCandidates = extractSpecializedCandidates(
      format,
      rawContent,
      nonEmptyLines,
      filePath,
    );
  } else {
    const jsonLikeCount = nonEmptyLines.filter((l) =>
      l.trim().startsWith('{'),
    ).length;
    const isJsonl =
      filePath.toLowerCase().endsWith('.jsonl') ||
      (nonEmptyLines.length > 0 && jsonLikeCount >= nonEmptyLines.length * 0.5);

    rawCandidates = isJsonl
      ? parseJsonlCandidates(nonEmptyLines)
      : parseMarkdownOrTextCandidates(nonEmptyLines);
  }

  // Pick balanced recent highlights from the tail: recent prompts, errors, takeaways
  const recentPrompts = rawCandidates
    .filter((c) => c.kind === 'prompt')
    .slice(-3);
  const recentErrors = rawCandidates
    .filter((c) => c.kind === 'error')
    .slice(-3);
  const recentTakeaways = rawCandidates
    .filter((c) => c.kind === 'takeaway')
    .slice(-3);

  const orderedPool: RawCandidate[] = [
    ...recentPrompts,
    ...recentErrors,
    ...recentTakeaways,
  ];

  let totalRedactions = 0;
  const categorySet = new Set<string>();
  const seen = new Set<string>();
  const highlights: string[] = [];

  for (const item of orderedPool) {
    const prefix =
      item.kind === 'prompt'
        ? 'Prompt'
        : item.kind === 'error'
          ? 'Error'
          : 'Takeaway';
    const scrubbed = redactSensitiveText(item.text);
    totalRedactions += scrubbed.redactions;
    for (const cat of scrubbed.categories) {
      categorySet.add(cat);
    }
    const formatted = `${prefix}: ${compactOneLine(scrubbed.text)}`;
    if (seen.has(formatted)) {
      continue;
    }
    seen.add(formatted);
    highlights.push(formatted);
    if (highlights.length >= maxHighlights) {
      break;
    }
  }

  return {
    highlights,
    rawTokens,
    redactions: totalRedactions,
    redactedCategories: Array.from(categorySet),
  };
}

/**
 * Opt-in local session transcript tail extractor supporting Claude/Codex JSONL
 * and Markdown/plain-text logs, scrubbing every extracted highlight.
 */
export function extractTranscriptHighlights(
  filePath: string,
  maxHighlights = 6,
): string[] {
  return extractTranscriptReport(filePath, maxHighlights).highlights;
}
