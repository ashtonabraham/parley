import path from 'node:path';
import { type AskItem, type Attachment, type Item, type Maker, MAKERS } from '../shared/types.ts';

type Input = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Path as the person thinks of it: relative to the project when inside it. */
export function shortPath(p: string, cwd: string): string {
  if (!p) return '';
  const rel = path.relative(cwd, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
}

/** Turn a raw tool call into words. `asking` gives the request form. */
export function describeTool(tool: string, input: Input, cwd: string, asking = false): { label: string; detail: string } {
  const file = shortPath(str(input.file_path) || str(input.notebook_path) || str(input.path), cwd);
  const say = (done: string, ask: string) => (asking ? ask : done);
  switch (tool) {
    case 'Bash': return { label: say(str(input.description) || 'Ran a command', 'Run this command?'), detail: str(input.command) + (input.in_folder ? `\n\nin ${str(input.in_folder)}` : '') };
    case 'Read': return { label: say('Read', 'Read this file?'), detail: file };
    case 'Write': return { label: say('Wrote', 'Write this file?'), detail: file };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': return { label: say('Edited', 'Make this edit?'), detail: file };
    case 'Changes': {
      const files = (input.files as FileEdit[]).map((f) => ({ ...f, name: shortPath(f.file, cwd) + (f.to ? ` → ${shortPath(f.to, cwd)}` : '') }));
      const [one] = files, [done, ask] = WHAT[one!.what]!;
      if (files.length === 1) return { label: say(done, `${ask} this file?`), detail: one!.name };
      return { label: say('Changed files', `Make these ${files.length} changes?`), detail: files.map((f) => `${WHAT[f.what]![1]} ${f.name}`).join('\n') };
    }
    case 'Glob':
    case 'Grep': return { label: say('Searched for', 'Search for this?'), detail: str(input.pattern) };
    case 'WebFetch': return { label: say('Opened', 'Open this page?'), detail: str(input.url) };
    case 'WebSearch': return { label: say('Searched the web for', 'Search the web?'), detail: str(input.query) };
    case 'Task':
    case 'Agent': return { label: say('Handed off', 'Hand this off to a helper?'), detail: str(input.description) };
    case 'TodoWrite': return { label: 'Updated its to-do list', detail: '' };
    case 'Skill': return { label: say('Used a skill', 'Use this skill?'), detail: str(input.skill) };
    default: {
      // MCP tools arrive as mcp__server__tool_name.
      const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
      const name = mcp ? `${mcp[2]!.replace(/_/g, ' ')} (${mcp[1]!.replace(/_/g, ' ')})` : tool;
      return { label: say(`Used ${name}`, `Use ${name}?`), detail: asking ? compact(input) : '' };
    }
  }
}

/** One file of several that Codex changes together. */
interface FileEdit { file: string; what: 'add' | 'delete' | 'update' | 'move'; to?: string; before: string; after: string }
const WHAT: Record<FileEdit['what'], [done: string, ask: string]> = { add: ['Wrote', 'Write'], delete: ['Deleted', 'Delete'], update: ['Edited', 'Edit'], move: ['Moved', 'Move'] };

function compact(input: Input): string {
  const s = JSON.stringify(input, null, 2);
  return s === '{}' ? '' : s.slice(0, 2000);
}

export function describeEdit(tool: string, input: Input): AskItem['edit'] {
  if (tool === 'Edit') return { before: str(input.old_string), after: str(input.new_string) };
  if (tool === 'Write') return { before: '', after: str(input.content) };
  if (tool === 'Changes') {
    const files = input.files as FileEdit[];
    const side = (of: 'before' | 'after'): string => files.filter((f) => f[of]).map((f) => (files.length > 1 ? `${path.basename(f.file)}:\n${f[of]}` : f[of])).join('\n\n');
    return { before: side('before'), after: side('after') };
  }
  if (tool === 'MultiEdit' && Array.isArray(input.edits)) {
    const edits = input.edits as Input[];
    return { before: edits.map((e) => str(e.old_string)).join('\n…\n'), after: edits.map((e) => str(e.new_string)).join('\n…\n') };
  }
  return undefined;
}

interface Suggestion { type?: string; mode?: string; label?: string; rules?: { toolName?: string; ruleContent?: string }[] }

/** Say exactly what "always" would grant, using the agent's own suggestion. */
export function describeAlways(suggestions: unknown): string | undefined {
  if (!Array.isArray(suggestions)) return undefined;
  for (const s of suggestions as Suggestion[]) {
    if (s.type === 'keep') return s.label;
    if (s.type === 'setMode' && s.mode === 'acceptEdits') return 'Allow all edits';
    if (s.type === 'addRules' && s.rules?.length) {
      const names = s.rules.map((r) => r.ruleContent || r.toolName).filter(Boolean);
      if (names.length) return `Always allow ${names.join(', ')}`;
    }
    if (s.type === 'addDirectories') return 'Allow this folder';
  }
  return undefined;
}

/** Enough of a conversation to name it by: how it began and where it has got to. */
export function digest(items: Item[]): string {
  const said = items.flatMap((i) => (i.kind === 'user' && i.text ? [`User: ${clip(i.text)}`] : i.kind === 'agent' && i.text ? [`Assistant: ${clip(i.text)}`] : []));
  return (said.length > 12 ? [...said.slice(0, 3), '…', ...said.slice(-9)] : said).join('\n');
}
const clip = (s: string): string => (s.length > 500 ? `${s.slice(0, 500)}…` : s);

/** As much as is passed on, in letters. That's some forty pages. */
const TELL = 60_000;
/**
 * What was said and done, in writing, for a model from another company that takes over. It can't read the session
 * of the one before. If there's too much, the beginning goes.
 */
export function recount(items: Item[], from: Maker): string {
  const files = (list: Attachment[]): string => (list.length ? `\n(with ${list.map((a) => a.path).join(', ')})` : '');
  const told = items.flatMap((i): string[] => {
    switch (i.kind) {
      case 'user': return [`User: ${i.text}${files(i.attachments)}`];
      case 'agent': return i.text ? [`Assistant: ${i.text}`] : [];
      case 'tool': return [`(Assistant: ${i.label}${i.detail ? ` ${clip(i.detail)}` : ''}${i.state === 'done' ? '' : i.state === 'failed' ? ', which failed' : ', which didn’t happen'})`];
      case 'plan': return [`Assistant’s plan${i.state === 'allowed' ? ', which the user approved' : ''}: ${i.plan}`];
      case 'question': return i.questions.map((q) => `Assistant: ${q.question}\nUser: ${i.answers?.[q.question] ?? '(no answer)'}`);
      default: return [];
    }
  });
  if (!told.length) return '';
  let first = told.length, room = TELL;
  while (first > 0 && (room -= told[first - 1]!.length) > 0) first--;
  if (first === told.length) { first--; told[first] = `…${told[first]!.slice(-TELL)}`; } // One message that's too long by itself.
  return [
    `Until now the user was talking to another assistant, ${MAKERS[from].name}, in this same project. This is what was said and done, so that you can carry on from there. It may be out of date, so look at the files before you rely on it.`,
    `<conversation_so_far>\n${first ? '(The beginning is left out.)\n\n' : ''}${told.slice(first).join('\n\n')}\n</conversation_so_far>`,
    'The user’s message to you follows.',
  ].join('\n\n');
}

/** As many letters as fit on one line of the sidebar. */
const FITS = 24;
const JOINING = /^(a|an|and|as|at|by|for|from|in|into|of|on|or|the|to|via|vs|with|&|\+|[-–—/|]+)$/i;

/**
 * A name that fits in the sidebar. Names start with what matters most, so words go from the end, and then
 * any that would be left hanging, like "for the". One very long word stays whole.
 */
export function shortName(name: string): string {
  const words = name.trim().split(/\s+/);
  if (words.join(' ').length <= FITS) return words.join(' ');
  while (words.length > 1 && (words.join(' ').length > FITS || JOINING.test(words.at(-1)!))) words.pop();
  return words.join(' ').replace(/[\s,;:.–—-]+$/, '');
}

/** The first line of a message, as a name. */
export function titleFrom(text: string): string {
  return shortName(text.replace(/[`*_#>]/g, '').split('\n').map((l) => l.trim()).find(Boolean) ?? '');
}
