// A small, believable project and a scripted agent to work on it. Used by the
// interface tests and to record the README screenshots.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const FILES = {
  'package.json': '{\n  "name": "recipe-box",\n  "type": "module",\n  "scripts": { "dev": "node server.js", "test": "node --test" }\n}\n',
  'index.html': '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width">\n<title>Recipe Box</title>\n<link rel="stylesheet" href="style.css">\n</head>\n<body>\n<header><h1>Recipe Box</h1><p>Tonight: lemon orzo with peas</p></header>\n<ol><li>Boil the orzo in salted water for 8 minutes.</li><li>Add the peas for the last minute.</li><li>Stir in lemon, butter and parmesan.</li></ol>\n<button id="save">Save recipe</button>\n<script type="module" src="save.js"></script>\n</body>\n</html>\n',
  'style.css': 'body { font: 17px/1.6 Georgia, serif; max-width: 34rem; margin: 3rem auto; padding: 0 1.25rem; color: #22301f; background: #fbfcf7; }\nh1 { font-size: 2.6rem; margin: 0; color: #35592c; }\nli { margin: .6rem 0; }\nbutton { font: inherit; padding: .7rem 1.4rem; border: 0; border-radius: .6rem; background: #35592c; color: white; }\n',
  'save.js': "import { store } from './store.js';\n\nconst button = document.querySelector('#save');\n\nbutton.addEventListener('mousedown', () => {\n  store.save(document.title);\n  button.textContent = 'Saved';\n});\n",
  'store.js': "export const store = {\n  save(name) {\n    const all = JSON.parse(localStorage.getItem('recipes') ?? '[]');\n    localStorage.setItem('recipes', JSON.stringify([...all, name]));\n  },\n};\n",
  'store.test.js': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { store } from './store.js';\n\ntest('saves a recipe', () => {\n  const data = {};\n  globalThis.localStorage = { getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };\n  store.save('Orzo');\n  assert.deepEqual(JSON.parse(data.recipes), ['Orzo']);\n});\n",
  'server.js': "import { readFile } from 'node:fs/promises';\nimport http from 'node:http';\nconst types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };\nconst port = process.env.PORT ?? 5173;\nhttp.createServer(async (req, res) => {\n  const name = req.url === '/' ? 'index.html' : req.url.slice(1).split('?')[0];\n  try { const body = await readFile(name); res.writeHead(200, { 'content-type': types[name.split('.').pop()] ?? 'text/plain' }).end(body); }\n  catch { res.writeHead(404).end('Not found'); }\n}).listen(port, () => console.log(`Recipe Box is running at http://localhost:${port}/`));\n",
};

export function makeProject(parent, name = 'recipe-box') {
  const dir = path.join(parent, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(FILES)) writeFileSync(path.join(dir, file), body);
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['commit', '-qm', 'Recipe Box']]) execFileSync('git', args, { cwd: dir, env });
  return dir;
}

/** Names for the conversations the script can have. */
export const title = (text) => (/hello again/i.test(text) ? 'A quick hello' : /save button/i.test(text) ? 'Saving on phones' : 'Recipe Box');

let n = 0;
const use = (name, input) => ({ type: 'tool_use', id: `toolu_demo${++n}`, name, input });
const text = (t) => ({ type: 'text', text: t });

/** Work out what comes next from the conversation so far, the way a model would. */
export function agent(dir) {
  const file = (f) => path.join(dir, f);
  return (body) => {
    const isPrompt = (m) => m.role === 'user' && (typeof m.content === 'string' || m.content.some((c) => c.type === 'text' && !c.text.startsWith('<system-reminder>')) && !m.content.some((c) => c.type === 'tool_result'));
    const at = body.messages.findLastIndex(isPrompt);
    const content = body.messages[at]?.content ?? '';
    const ask = (typeof content === 'string' ? content : content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')).toLowerCase();
    const step = body.messages.slice(at + 1).filter((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_result')).length;
    const results = body.messages.at(-1)?.content;
    const refused = Array.isArray(results) && results.some((c) => c.is_error && /user said no/i.test(JSON.stringify(c.content)));
    if (refused) return [text('Okay, I’ll leave that as it is.')];

    if (ask.includes('save button')) return [
      [text('I’ll look at how saving is wired up.'), use('Read', { file_path: file('save.js') }), use('Read', { file_path: file('store.js') }), use('Read', { file_path: file('index.html') })],
      [text('Found it. The button listens for `mousedown`, which phones only send after a delay, and not at all if your finger moves. `click` works for touch, mouse and keyboard.'), use('Edit', { file_path: file('save.js'), old_string: "button.addEventListener('mousedown', () => {\n  store.save(document.title);\n  button.textContent = 'Saved';\n});", new_string: "button.addEventListener('click', () => {\n  store.save(document.title);\n  button.textContent = 'Saved';\n  button.disabled = true;\n});" })],
      [use('Bash', { command: 'npm test', description: 'Run the tests' })],
      [text('Fixed, and the tests pass. Tapping **Save recipe** now works on phones.\n\nI also disable the button after saving, so a double tap can’t save the same recipe twice:\n\n```js\nbutton.addEventListener(\'click\', () => {\n  store.save(document.title);\n  button.textContent = \'Saved\';\n  button.disabled = true;\n});\n```')],
    ][step] ?? [text('Done.')];
    if (ask.includes('keep recipes')) return [
      [use('AskUserQuestion', { questions: [{ question: 'Where should recipes be kept?', header: 'Storage', multiSelect: false, options: [{ label: 'In the browser', description: 'Simple and private, but stays on one device' }, { label: 'In a small database', description: 'Works across devices. Needs a server' }] }] })],
      [text('Good choice. That’s how it works today, so there’s nothing to move.')],
    ][step] ?? [text('Done.')];
    if (ask.includes('long label')) return [
      [use('Bash', { command: `echo ${'very-long-argument-'.repeat(12)}`, description: 'Check which project the server on this port belongs to and whether it responds properly' })],
      [text('Checked.')],
    ][step] ?? [text('Done.')];
    // It writes the plan to the file it's told about, and then asks you about it.
    if (ask.includes('make a plan')) return [
      [use('Write', { file_path: /\/[^\s"\\]+\.claude\/plans\/[^\s"\\]+\.md/.exec(JSON.stringify(body.messages))?.[0], content: '## Move to click\n\n1. Listen for `click`.\n2. Test it on a phone.\n3. Remove the old handler.\n' })],
      [use('ExitPlanMode', {})],
      [text('On it.')],
    ][step] ?? [text('Done.')];
    if (ask.includes('add notes')) return [
      [use('Write', { file_path: file('notes.md'), content: '# Notes\n\nTry it with asparagus.\n' })],
      [text('Added `notes.md`.')],
    ][step] ?? [text('Done.')];
    // Long enough that it's always still going when a test presses Stop, however slow the machine.
    if (ask.includes('long story')) return [text(Array.from({ length: 2000 }, (_, i) => `Paragraph ${i + 1}. The orzo simmered while the peas waited their turn.`).join('\n\n'))];
    if (ask.includes('trouble')) return [text('<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>[a link](javascript:window.hacked=1) and a table:\n\n| A | B |\n|---|---|\n| 1 | 2 |')];
    return [text('Happy to help. What would you like to change?')];
  };
}
