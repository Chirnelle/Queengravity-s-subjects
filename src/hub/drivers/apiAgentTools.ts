/**
 * REQ-030: Bounded local workspace tool-calling engine for ALL `api_agent` providers
 * (OpenCode Go, DeepSeek, Groq, OpenRouter, Gemini, Anthropic, Ollama, and any
 * user-added custom provider).
 *
 * Security invariants:
 * - Every file read/write/edit/list is strictly sandboxed inside `cwd`.
 * - Path traversal outside `cwd` is rejected.
 * - `run_command` is ONLY exposed when permissionMode explicitly authorizes shell
 *   execution (`bypassPermissions` | `auto` | `dontAsk`). Default `acceptEdits`
 *   exposes file read/write/edit/list only.
 * - Node stdlib only; no Electron imports.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface LocalToolContext {
  cwd: string;
  allowShell: boolean;
  modifiedFiles: Set<string>;
}

export interface LocalToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface LocalToolResult {
  ok: boolean;
  output: string;
  modifiedPath?: string;
}

const MAX_READ_BYTES = 32 * 1024;
const MAX_READ_LINES = 400;
const MAX_LIST_ENTRIES = 120;
const MAX_CMD_OUTPUT_CHARS = 8000;
const DEFAULT_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '__pycache__', '.venv']);

export function isShellAuthorized(permissionMode?: string): boolean {
  const m = (permissionMode || '').trim();
  return m === 'bypassPermissions' || m === 'auto' || m === 'dontAsk';
}

/** Resolve `targetPath` strictly inside `cwd`; throws on traversal outside `cwd`. */
export function resolveSafeWorkspacePath(cwd: string, targetPath: string): { abs: string; rel: string } {
  const root = path.resolve(cwd);
  const cleaned = (targetPath || '.').trim();
  const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(root, cleaned);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" escapes workspace cwd "${root}".`);
  }
  return { abs, rel: rel.replace(/\\/g, '/') || '.' };
}

interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

function getToolSpecs(allowShell: boolean): ToolSpec[] {
  const specs: ToolSpec[] = [
    {
      name: 'list_dir',
      description: 'List files and directories inside the workspace cwd.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory path inside cwd (default ".").' },
          maxEntries: { type: 'number', description: 'Max entries to return (default 80, max 120).' },
        },
      },
    },
    {
      name: 'read_file',
      description: 'Read a text file inside the workspace cwd with 1-based line numbers.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative or absolute file path inside cwd.' },
          startLine: { type: 'number', description: '1-based inclusive start line (default 1).' },
          endLine: { type: 'number', description: '1-based inclusive end line (max 400 lines per read).' },
        },
        required: ['path'],
      },
    },
    {
      name: 'edit_file',
      description: 'Replace an exact text block in an existing file inside cwd.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path inside cwd.' },
          target: { type: 'string', description: 'Exact existing text to replace.' },
          replacement: { type: 'string', description: 'Replacement text.' },
          replaceAll: { type: 'boolean', description: 'Replace all occurrences (default false).' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
    {
      name: 'write_file',
      description: 'Create or overwrite a file inside cwd (creates parent directories automatically).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path inside cwd.' },
          content: { type: 'string', description: 'Full file contents to write.' },
        },
        required: ['path', 'content'],
      },
    },
  ];
  if (allowShell) {
    specs.push({
      name: 'run_command',
      description: 'Run a non-interactive shell command inside cwd and return stdout/stderr + exit code.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command string to execute in cwd.' },
          timeoutSec: { type: 'number', description: 'Timeout in seconds (default 30, max 60).' },
        },
        required: ['command'],
      },
    });
  }
  return specs;
}

export function getOpenAiToolSchemas(allowShell: boolean): Array<Record<string, unknown>> {
  return getToolSpecs(allowShell).map((spec) => ({
    type: 'function',
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    },
  }));
}

export function getAnthropicToolSchemas(allowShell: boolean): Array<Record<string, unknown>> {
  return getToolSpecs(allowShell).map((spec) => ({
    name: spec.name,
    description: spec.description,
    input_schema: spec.parameters,
  }));
}

export function getGoogleToolSchemas(allowShell: boolean): Array<Record<string, unknown>> {
  return [
    {
      functionDeclarations: getToolSpecs(allowShell).map((spec) => ({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
      })),
    },
  ];
}

export function buildLocalToolsSystemNote(cwd: string, allowShell: boolean): string {
  const toolNames = allowShell
    ? 'list_dir, read_file, edit_file, write_file, run_command'
    : 'list_dir, read_file, edit_file, write_file';
  return (
    `[Workspace Tools Active] You have direct local workspace tools (${toolNames}) scoped strictly to cwd="${cwd}". ` +
    'Use edit_file or write_file to apply code changes directly on disk instead of only outputting code blocks. ' +
    'After editing, summarize the exact modified file paths and changes concisely.'
  );
}

function runShellInCwd(command: string, cwd: string, timeoutSec: number): Promise<LocalToolResult> {
  const clampedMs = Math.max(1000, Math.min(60_000, Math.floor((timeoutSec || 30) * 1000)));
  const isWin = process.platform === 'win32';
  const exe = isWin ? 'powershell.exe' : '/bin/sh';
  const args = isWin
    ? ['-NoProfile', '-NonInteractive', '-Command', command]
    : ['-lc', command];
  return new Promise((resolve) => {
    execFile(exe, args, { cwd, timeout: clampedMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
        ? (err as unknown as { code: number }).code
        : err
          ? 1
          : 0;
      const combined = [stdout ? `stdout:\n${stdout}` : '', stderr ? `stderr:\n${stderr}` : '']
        .filter(Boolean)
        .join('\n')
        .slice(0, MAX_CMD_OUTPUT_CHARS);
      resolve({
        ok: code === 0,
        output: `exit_code=${code}\n${combined || '(no output)'}`,
      });
    });
  });
}

export async function executeLocalToolCall(
  call: LocalToolCall,
  ctx: LocalToolContext,
): Promise<LocalToolResult> {
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  try {
    switch (call.name) {
      case 'list_dir': {
        const target = typeof args.path === 'string' && args.path.trim() ? args.path : '.';
        const maxEntries = Math.max(
          1,
          Math.min(MAX_LIST_ENTRIES, typeof args.maxEntries === 'number' ? Math.floor(args.maxEntries) : 80),
        );
        const { abs, rel } = resolveSafeWorkspacePath(ctx.cwd, target);
        const dirents = fs.readdirSync(abs, { withFileTypes: true });
        const lines: string[] = [];
        for (const d of dirents) {
          if (rel === '.' && DEFAULT_IGNORE_DIRS.has(d.name)) continue;
          lines.push(d.isDirectory() ? `${d.name}/` : d.name);
          if (lines.length >= maxEntries) break;
        }
        return {
          ok: true,
          output: `dir=${rel} (${lines.length} entries${dirents.length > lines.length ? `, total=${dirents.length}` : ''})\n${lines.join('\n')}`,
        };
      }
      case 'read_file': {
        const filePath = typeof args.path === 'string' ? args.path : '';
        if (!filePath.trim()) return { ok: false, output: 'Error: path is required.' };
        const { abs, rel } = resolveSafeWorkspacePath(ctx.cwd, filePath);
        if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
          return { ok: false, output: `Error: file not found or is a directory: ${rel}` };
        }
        const raw = fs.readFileSync(abs, 'utf8');
        const allLines = raw.split(/\r?\n/);
        const start = Math.max(1, typeof args.startLine === 'number' ? Math.floor(args.startLine) : 1);
        const reqEnd = typeof args.endLine === 'number' ? Math.floor(args.endLine) : start + MAX_READ_LINES - 1;
        const end = Math.min(allLines.length, Math.max(start, Math.min(reqEnd, start + MAX_READ_LINES - 1)));
        const slice = allLines
          .slice(start - 1, end)
          .map((line, i) => `${start + i}: ${line}`)
          .join('\n')
          .slice(0, MAX_READ_BYTES);
        return {
          ok: true,
          output: `file=${rel} lines=${start}-${end}/${allLines.length}\n${slice}`,
        };
      }
      case 'edit_file': {
        const filePath = typeof args.path === 'string' ? args.path : '';
        const target = typeof args.target === 'string' ? args.target : '';
        const replacement = typeof args.replacement === 'string' ? args.replacement : '';
        const replaceAll = args.replaceAll === true;
        if (!filePath.trim()) return { ok: false, output: 'Error: path is required.' };
        if (!target) return { ok: false, output: 'Error: target is required and must be non-empty.' };
        const { abs, rel } = resolveSafeWorkspacePath(ctx.cwd, filePath);
        if (!fs.existsSync(abs)) return { ok: false, output: `Error: file does not exist: ${rel}` };
        const before = fs.readFileSync(abs, 'utf8');
        const firstIdx = before.indexOf(target);
        if (firstIdx < 0) {
          return { ok: false, output: `Error: target text not found in ${rel}. Read the file first and match exact text.` };
        }
        if (!replaceAll && before.indexOf(target, firstIdx + target.length) >= 0) {
          return {
            ok: false,
            output: `Error: target text appears multiple times in ${rel}. Include more surrounding context or set replaceAll=true.`,
          };
        }
        const after = replaceAll
          ? before.split(target).join(replacement)
          : before.slice(0, firstIdx) + replacement + before.slice(firstIdx + target.length);
        fs.writeFileSync(abs, after, 'utf8');
        ctx.modifiedFiles.add(rel);
        return {
          ok: true,
          output: `Edited ${rel} successfully.`,
          modifiedPath: rel,
        };
      }
      case 'write_file': {
        const filePath = typeof args.path === 'string' ? args.path : '';
        const content = typeof args.content === 'string' ? args.content : '';
        if (!filePath.trim()) return { ok: false, output: 'Error: path is required.' };
        const { abs, rel } = resolveSafeWorkspacePath(ctx.cwd, filePath);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
        ctx.modifiedFiles.add(rel);
        return {
          ok: true,
          output: `Wrote ${rel} (${Buffer.byteLength(content, 'utf8')} bytes).`,
          modifiedPath: rel,
        };
      }
      case 'run_command': {
        if (!ctx.allowShell) {
          return {
            ok: false,
            output: 'Error: run_command is disabled under current permissionMode (acceptEdits). Use file tools only.',
          };
        }
        const command = typeof args.command === 'string' ? args.command.trim() : '';
        if (!command) return { ok: false, output: 'Error: command is required.' };
        const timeoutSec = typeof args.timeoutSec === 'number' ? args.timeoutSec : 30;
        return await runShellInCwd(command, ctx.cwd, timeoutSec);
      }
      default:
        return { ok: false, output: `Error: unknown tool "${call.name}".` };
    }
  } catch (error) {
    return {
      ok: false,
      output: `Error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function isUnsupportedToolsError(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /tool(?:s|_choice)?\b.*(?:not\s+support|unsupported|invalid|unknown|not\s+allowed)|function\s*call(?:ing)?\s*(?:is\s+)?not\s+support/i.test(
    bodyText,
  );
}
