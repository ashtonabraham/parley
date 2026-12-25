import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { changes, commit, discard, findFiles, inside, parseDiff, rank } from '../src/core/git.ts';
import { tempDir } from './support/claude-env.ts';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.co', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.co' });
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function repo(files: Record<string, string>): string {
  const dir = tempDir('repo');
  sh(dir, 'init', '-q', '-b', 'main');
  for (const [name, body] of Object.entries(files)) { mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), body); }
  if (Object.keys(files).length) { sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'start'); }
  return dir;
}
const trashTo = (bin: string) => async (p: string) => renameSync(p, path.join(bin, path.basename(p)));

test('reports edits, new files and deletions with line counts', async () => {
  const dir = repo({ 'a.txt': 'one\ntwo\nthree\n', 'gone.txt': 'bye\n' });
  writeFileSync(path.join(dir, 'a.txt'), 'one\n2\nthree\nfour\n');
  writeFileSync(path.join(dir, 'new file.txt'), 'x\ny\n');
  rmSync(path.join(dir, 'gone.txt'));
  const c = await changes(dir);
  assert.equal(c.branch, 'main');
  assert.deepEqual(c.files.map((f) => [f.path, f.status, f.added, f.removed]), [['a.txt', 'modified', 2, 1], ['gone.txt', 'deleted', 0, 1], ['new file.txt', 'added', 2, 0]]);
  assert.deepEqual(c.files[0]!.hunks[0]!.lines.find((l) => l.text === '2'), { type: 'add', text: '2', newNo: 2 });
});

test('works before the first commit, and can make it', async () => {
  const dir = repo({});
  writeFileSync(path.join(dir, 'a.txt'), 'hi\n');
  assert.equal((await changes(dir)).files[0]!.status, 'added');
  await commit(dir, 'First', ['a.txt']);
  assert.equal(sh(dir, 'log', '--format=%s').trim(), 'First');
  assert.equal((await changes(dir)).files.length, 0);
});

test('commits only the chosen files', async () => {
  const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  for (const f of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(path.join(dir, f), 'changed\n');
  await commit(dir, 'Just a and c', ['a.txt', 'c.txt']);
  assert.deepEqual((await changes(dir)).files.map((f) => f.path), ['b.txt']);
});

test('discarding restores the file and keeps the discarded version', async () => {
  const dir = repo({ 'a.txt': 'original\n' });
  const bin = tempDir('bin');
  writeFileSync(path.join(dir, 'a.txt'), 'agent version\n');
  writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  await discard(dir, 'a.txt', trashTo(bin));
  await discard(dir, 'new.txt', trashTo(bin));
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'original\n');
  assert.equal(readFileSync(path.join(bin, 'a.txt'), 'utf8'), 'agent version\n');
  assert.ok(!existsSync(path.join(dir, 'new.txt')) && existsSync(path.join(bin, 'new.txt')));
  assert.equal((await changes(dir)).files.length, 0);
});

test('file names that look like patterns only match themselves', async () => {
  const dir = repo({ '[id].tsx': 'one\n', 'i.tsx': 'one\n' });
  writeFileSync(path.join(dir, '[id].tsx'), 'two\n');
  writeFileSync(path.join(dir, 'i.tsx'), 'two\n');
  await discard(dir, '[id].tsx', trashTo(tempDir('bin')));
  assert.deepEqual((await changes(dir)).files.map((f) => f.path), ['i.tsx']);
});

test('only shows changes inside the project when it is a subfolder', async () => {
  const dir = repo({ 'app/a.txt': 'a\n', 'other/b.txt': 'b\n' });
  writeFileSync(path.join(dir, 'app/a.txt'), 'A\n');
  writeFileSync(path.join(dir, 'other/b.txt'), 'B\n');
  assert.deepEqual((await changes(path.join(dir, 'app'))).files.map((f) => f.path), ['a.txt']);
});

test('a repository around the whole home folder does not count as the project', async () => {
  const home = repo({ 'dotfile': 'x\n' });
  mkdirSync(path.join(home, 'project'));
  const before = process.env.HOME;
  process.env.HOME = home;
  try { assert.equal((await changes(path.join(home, 'project'))).repo, false); } finally { process.env.HOME = before; }
});

test('diff content that looks like a diff header is kept as content', () => {
  const [f] = parseDiff('diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@ fn\n--- a/old\n+++ b/new\n same\n\\ No newline at end of file\n');
  assert.equal(f!.path, 'x');
  assert.deepEqual(f!.hunks[0]!.lines.map((l) => [l.type, l.text]), [['del', '-- a/old'], ['add', '++ b/new'], ['same', 'same']]);
});

test('refuses paths outside the project', () => {
  assert.throws(() => inside('/w/app', '../secret'));
  assert.throws(() => inside('/w/app', '/w/app-two/x'));
  assert.equal(inside('/w/app', 'src/x'), '/w/app/src/x');
});

test('file search prefers names over paths, then loose matches', async () => {
  assert.deepEqual(rank(['src/app/index.ts', 'docs/app.md', 'src/map.ts', 'lib/a/p/p.ts'], 'app'), ['docs/app.md', 'src/app/index.ts', 'lib/a/p/p.ts']);
  assert.deepEqual(await findFiles(repo({ 'x/readme.md': '' }), 'read'), ['x/readme.md']);
});
