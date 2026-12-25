import { execFile } from 'node:child_process';
import { lstat, readFile, readlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Changes, DiffLine, FileChange, Hunk } from '../shared/types.ts';

const MAX_FILES = 300;
const MAX_LINES = 3000;
/** Git's well-known empty tree: lets a repo with no commits diff like any other. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** File names like `[id].tsx` are names, not patterns. */
const LITERAL = ['--literal-pathspecs'];

class GitError extends Error {}

function git(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((ok, fail) => {
    const child = execFile('git', ['-c', 'core.quotepath=off', ...args], {
      cwd, maxBuffer: 64 * 1024 * 1024, timeout: 20_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    }, (err, stdout, stderr) => (err ? fail(new GitError(stderr.trim() || err.message)) : ok(stdout)));
    if (input !== undefined) child.stdin?.end(input);
  });
}

/**
 * The repository this folder belongs to, or null. A repo rooted at the home
 * folder (dotfiles, usually) does not count: treating it as the project would
 * mean scanning, and offering to discard, everything the person owns.
 */
async function repoRoot(cwd: string): Promise<string | null> {
  try {
    const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
    return root === os.homedir() && cwd !== root ? null : root;
  } catch { return null; }
}

async function base(cwd: string): Promise<string> {
  try { return (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).trim(); } catch { return EMPTY_TREE; }
}

export async function changes(cwd: string): Promise<Changes> {
  if (!(await repoRoot(cwd))) return { repo: false, files: [], more: 0 };
  const [from, branch, untracked] = await Promise.all([
    base(cwd),
    git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).then((s) => s.trim(), () => ''),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']).then((s) => s.split('\0').filter(Boolean)),
  ]);
  const diff = await git(cwd, ['diff', '--no-color', '--no-ext-diff', '--relative', '-M', from, '--', '.']);
  const files = parseDiff(diff);
  for (const file of untracked.slice(0, MAX_FILES)) files.push(await newFile(cwd, file));
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { repo: true, branch, files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES) + Math.max(0, untracked.length - MAX_FILES) };
}

async function newFile(cwd: string, file: string): Promise<FileChange> {
  const full = path.join(cwd, file);
  const out: FileChange = { path: file, status: 'added', added: 0, removed: 0, binary: false, truncated: false, hunks: [] };
  try {
    const info = await lstat(full);
    if (info.isSymbolicLink()) { fill(out, await readlink(full)); return out; }
    if (!info.isFile()) return out;
    if (info.size > 1_000_000) { out.truncated = true; return out; }
    const buf = await readFile(full);
    if (buf.subarray(0, 8000).includes(0)) { out.binary = true; return out; }
    fill(out, buf.toString('utf8'));
  } catch { /* Deleted between listing and reading; the next refresh drops it. */ }
  return out;
}

function fill(out: FileChange, text: string): void {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  out.added = lines.length;
  if (!lines.length) return;
  out.truncated = lines.length > MAX_LINES;
  out.hunks = [{ header: '', lines: lines.slice(0, MAX_LINES).map((t, i): DiffLine => ({ type: 'add', text: t, newNo: i + 1 })) }];
}

const unquote = (s: string): string =>
  s.startsWith('"') ? s.slice(1, -1).replace(/\\(["\\tn])/g, (_, c: string) => ({ t: '\t', n: '\n' })[c] ?? c) : s;

/** Parse `git diff` output. Exported for tests. */
export function parseDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  let file: FileChange | undefined;
  let hunk: Hunk | undefined;
  let oldNo = 0, newNo = 0, oldLeft = 0, newLeft = 0, shown = 0;

  for (const line of diff.split('\n')) {
    // Count lines by the hunk header, so content that looks like a header is never misread.
    if (file && hunk && (oldLeft > 0 || newLeft > 0)) {
      const mark = line[0];
      const entry: DiffLine | undefined =
        mark === '+' ? { type: 'add', text: line.slice(1), newNo: newNo++ }
        : mark === '-' ? { type: 'del', text: line.slice(1), oldNo: oldNo++ }
        : mark === ' ' || line === '' ? { type: 'same', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ }
        : undefined; // "\ No newline at end of file"
      if (!entry) continue;
      if (entry.type !== 'add') oldLeft--;
      if (entry.type !== 'del') newLeft--;
      if (entry.type === 'add') file.added++;
      if (entry.type === 'del') file.removed++;
      if (++shown <= MAX_LINES) hunk.lines.push(entry); else file.truncated = true;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const same = /^diff --git a\/(.+) b\/\1$/.exec(line);
      file = { path: same?.[1] ?? '', status: 'modified', added: 0, removed: 0, binary: false, truncated: false, hunks: [] };
      files.push(file);
      hunk = undefined;
      shown = 0;
      continue;
    }
    if (!file) continue;
    const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (at) {
      oldNo = Number(at[1]); oldLeft = Number(at[2] ?? 1);
      newNo = Number(at[3]); newLeft = Number(at[4] ?? 1);
      hunk = { header: at[5] ?? '', lines: [] };
      file.hunks.push(hunk);
    } else if (line.startsWith('new file')) file.status = 'added';
    else if (line.startsWith('deleted file')) file.status = 'deleted';
    else if (line.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = unquote(line.slice(12)); }
    else if (line.startsWith('rename to ')) file.path = unquote(line.slice(10));
    else if (line.startsWith('Binary files ')) file.binary = true;
    else if (/^(---|\+\+\+) /.test(line) && !line.endsWith('/dev/null')) file.path = unquote(line.slice(4).replace(/\t$/, '')).replace(/^[ab]\//, '');
  }
  return files;
}

/** Resolve a path from the interface, refusing anything outside the project. */
export function inside(cwd: string, file: string): string {
  const full = path.resolve(cwd, file);
  if (!full.startsWith(cwd.endsWith(path.sep) ? cwd : cwd + path.sep)) throw new Error('That file is outside this project.');
  return full;
}

/**
 * Put one file back to how it was at the last commit. The current version goes
 * to the Trash first, so discarding is always recoverable.
 */
export async function discard(cwd: string, file: string, trash: (fullPath: string) => Promise<void>): Promise<void> {
  const change = (await changes(cwd)).files.find((f) => f.path === file);
  if (!change) return;
  const full = inside(cwd, change.path);
  if (change.status !== 'deleted') await trash(full);
  const original = change.oldPath ?? (change.status === 'added' ? null : change.path);
  if (change.status === 'added' || change.oldPath) await git(cwd, [...LITERAL, 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', change.path]);
  if (original) await git(cwd, [...LITERAL, 'checkout', 'HEAD', '--', original]);
}

export async function commit(cwd: string, message: string, paths: string[]): Promise<void> {
  if (!message.trim()) throw new Error('Write a commit message first.');
  if (!paths.length) throw new Error('Choose at least one file to commit.');
  const known = new Map((await changes(cwd)).files.map((f) => [f.path, f]));
  const list: string[] = [];
  for (const p of paths) {
    const f = known.get(p);
    if (!f) continue;
    list.push(f.path);
    if (f.oldPath) list.push(f.oldPath);
  }
  if (!list.length) throw new Error('Those files no longer have changes. Refresh and try again.');
  // `add` needs files to exist or be tracked; both hold for everything `changes` reports.
  const untracked = list.filter((p) => known.get(p)?.status === 'added');
  if (untracked.length) await git(cwd, [...LITERAL, 'add', '--', ...untracked]);
  await git(cwd, [...LITERAL, 'commit', '--quiet', '-m', message.trim(), '--only', '--', ...list]);
}

export async function startTracking(cwd: string): Promise<void> { await git(cwd, ['init', '--quiet']); }

/** Files for @-mentions, best matches first. */
export async function findFiles(cwd: string, query: string): Promise<string[]> {
  if (!(await repoRoot(cwd))) return [];
  const all = (await git(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'])).split('\0').filter(Boolean);
  return rank(all, query).slice(0, 8);
}

export function rank(files: string[], query: string): string[] {
  const q = query.toLowerCase();
  const scored: [number, string][] = [];
  for (const f of new Set(files)) {
    const s = score(f.toLowerCase(), q);
    if (s >= 0) scored.push([s, f]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1])).map((s) => s[1]);
}

/** Lower is better; -1 means the letters do not appear in order. */
function score(file: string, q: string): number {
  if (!q) return file.split('/').length;
  const name = file.slice(file.lastIndexOf('/') + 1);
  if (name.startsWith(q)) return 0;
  if (name.includes(q)) return 1;
  if (file.includes(q)) return 2;
  let i = 0;
  for (const c of file) if (c === q[i]) i++;
  return i === q.length ? 3 : -1;
}
