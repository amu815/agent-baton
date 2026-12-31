import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  clipboardFallbackHint,
  getClipboardCandidates,
  tryCopyToClipboard,
} from '../cli.js';

const runtime = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {},
  release = '',
) => ({ platform, env, release });

describe('resume clipboard helpers', () => {
  it('chooses platform and display-specific commands', () => {
    const names = (r: ReturnType<typeof runtime>) =>
      getClipboardCandidates(r).map((candidate) => candidate.cmd);
    assert.deepEqual(names(runtime('darwin')), ['pbcopy']);
    assert.deepEqual(names(runtime('win32')), ['powershell.exe', 'pwsh.exe', 'clip.exe']);
    assert.deepEqual(names(runtime('linux', { DISPLAY: ':1' })), ['xclip', 'xsel', 'wl-copy']);
    assert.deepEqual(names(runtime('linux', { WAYLAND_DISPLAY: 'wayland-1' })), ['wl-copy', 'xclip', 'xsel']);
    assert.deepEqual(names(runtime('linux', { WSL_DISTRO_NAME: 'fixture' })), ['clip.exe', 'xclip', 'xsel', 'wl-copy']);
    assert.deepEqual(names(runtime('linux', {}, '6.6-microsoft-standard-WSL2')), ['clip.exe', 'xclip', 'xsel', 'wl-copy']);
    assert.deepEqual(names(runtime('linux', { WSL_INTEROP: 'fixture', WAYLAND_DISPLAY: 'wayland-0' })), ['wl-copy', 'clip.exe', 'xclip', 'xsel']);
    assert.deepEqual(names(runtime('linux')), ['wl-copy', 'xclip', 'xsel']);
  });

  it('tries the next helper and stops on first success without invoking a shell', () => {
    const text = 'Synthetic prompt: 中文 — $HOME; $(echo not a command)\n';
    const calls: Array<{ cmd: string; args: string[]; opts: { input: Buffer | string; shell: false; timeout: number; stdio: unknown } }> = [];
    const result = tryCopyToClipboard(text, runtime('linux', { DISPLAY: ':1' }), (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (cmd === 'xclip') throw new Error('fixture: missing binary');
    });
    assert.equal(result, true);
    assert.deepEqual(calls.map(({ cmd, args }) => ({ cmd, args })), [
      { cmd: 'xclip', args: ['-selection', 'clipboard'] },
      { cmd: 'xsel', args: ['--clipboard', '--input'] },
    ]);
    for (const { opts } of calls) {
      assert.equal(opts.shell, false);
      assert.equal(opts.input, text);
      assert.equal(opts.timeout, 2500);
      assert.deepEqual(opts.stdio, ['pipe', 'ignore', 'ignore']);
    }
  });

  it('uses stdin for Windows PowerShell and Unicode clip.exe fallback', () => {
    const text = 'Synthetic prompt: 日本語 🧪\n"quoted"; $variable';
    const calls: Array<{ cmd: string; args: string[]; input: string | Buffer; shell: false }> = [];
    const copied = tryCopyToClipboard(text, runtime('win32'), (cmd, args, opts) => {
      calls.push({ cmd, args, input: opts.input, shell: opts.shell });
      if (cmd !== 'clip.exe') throw new Error('fixture: PowerShell unavailable');
    });
    assert.equal(copied, true);
    assert.deepEqual(calls.map((call) => call.cmd), ['powershell.exe', 'pwsh.exe', 'clip.exe']);
    for (const { cmd, args, input, shell } of calls) {
      assert.equal(shell, false);
      assert.ok(!args.join(' ').includes(text));
      if (cmd !== 'clip.exe') {
        assert.match(args.join(' '), /Set-Clipboard/);
        assert.equal(input, text);
      } else {
        assert.deepEqual(args, []);
        assert.ok(Buffer.isBuffer(input));
        assert.equal(input.toString('utf16le'), '\ufeff' + text);
      }
    }
  });

  it('keeps CLI JSON usable on clipboard success and failure using only fake helpers', { skip: process.platform !== 'linux' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-copy-e2e-'));
    try {
      const bin = path.join(dir, 'fake-bin');
      fs.mkdirSync(bin);
      const capture = path.join(dir, 'capture.txt');
      const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
      const env = {
        ...process.env,
        PATH: bin + path.delimiter + (process.env.PATH ?? ''),
        WAYLAND_DISPLAY: 'fixture',
        WSL_INTEROP: '',
        WSL_DISTRO_NAME: '',
        BATON_CLIPBOARD_TEST_PATH: capture,
      };
      const helper = (name: string, source: string) =>
        fs.writeFileSync(path.join(bin, name), '#!' + process.execPath + '\n' + source, { mode: 0o755 });
      helper('wl-copy', "require('node:fs').writeFileSync(process.env.BATON_CLIPBOARD_TEST_PATH, require('node:fs').readFileSync(0));");
      for (const name of ['xclip', 'xsel', 'clip.exe']) helper(name, 'process.exit(1);');
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo);
      const git = (args: string[]) => execFileSync('git', args, { cwd: repo, shell: false, stdio: 'ignore' });
      git(['init']);
      git(['config', 'user.name', 'test']);
      git(['config', 'user.email', 'test@example.invalid']);
      fs.writeFileSync(path.join(repo, 'test.txt'), 'synthetic');
      git(['add', '.']);
      git(['commit', '-m', 'fixture']);
      const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
        cwd: repo, env, encoding: 'utf8', shell: false,
      });
      assert.equal(run(['pack', '--from', 'claude', '--to', 'codex', '--goal', 'Test Unicode 中文', '--next', 'test', '--json']).status, 0);
      const result = run(['resume', '--copy', '--json']);
      assert.equal(result.status, 0);
      const output = JSON.parse(result.stdout) as { copied: boolean; prompt: string };
      assert.equal(output.copied, true);
      assert.equal(fs.readFileSync(capture, 'utf8'), output.prompt);
      helper('wl-copy', 'process.exit(1);');
      const failed = run(['resume', '--copy', '--json']);
      assert.equal(failed.status, 0);
      const fallback = JSON.parse(failed.stdout) as { copied: boolean; prompt: string };
      assert.equal(fallback.copied, false);
      assert.equal(fallback.prompt, output.prompt);
      assert.match(failed.stderr, /Copy the printed prompt manually/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses Unicode clipboard input on WSL and returns false only after all failures', () => {
    const text = 'fixture: ó';
    const attempts: string[] = [];
    assert.equal(tryCopyToClipboard(text, runtime('linux', {}, 'Microsoft'), (cmd, _args, options) => {
      attempts.push(cmd);
      assert.equal(cmd, 'clip.exe');
      assert.ok(Buffer.isBuffer(options.input));
      assert.equal(options.input.toString('utf16le'), '\ufeff' + text);
    }), true);
    assert.deepEqual(attempts, ['clip.exe']);
    const failed: string[] = [];
    assert.equal(tryCopyToClipboard(text, runtime('linux'), (cmd) => {
      failed.push(cmd);
      throw new Error('fixture: unavailable');
    }), false);
    assert.deepEqual(failed, ['wl-copy', 'xclip', 'xsel']);
    assert.match(clipboardFallbackHint(runtime('darwin')), /pbcopy/);
    assert.match(clipboardFallbackHint(runtime('win32')), /PowerShell/);
    assert.match(clipboardFallbackHint(runtime('linux', { WSL_INTEROP: 'fixture' })), /interoperability/);
    assert.match(clipboardFallbackHint(runtime('linux')), /wl-clipboard.*xclip\/xsel/);
  });
});
