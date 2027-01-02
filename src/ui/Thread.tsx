import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AgentItem, AskItem, Conversation, Item, PlanItem, QuestionItem, ToolItem, UserItem } from '../shared/types.ts';
import { FOLDER, makerOf, MAKERS } from '../shared/types.ts';
import { Icon, stillness, threadTime, TRUST } from './bits.tsx';
import { Bubble, growing, isShowing, nowShowing, Picture, pull, Reply, since } from './Bubble.tsx';
import { Card } from './Card.tsx';
import { highlight, languageOf, Markdown } from './markdown.tsx';
import { attempt, engine, runInTerminal, useStore } from './store.ts';

// ── Shaping ──────────────────────────────────────────────────────────────────

type Block = { type: 'item'; item: Exclude<Item, ToolItem>; tail: boolean } | { type: 'work'; id: string; tools: ToolItem[] } | { type: 'time'; id: string; at: number };

const settled = (b: Block): boolean => b.type === 'item' && b.item.kind === 'ask' && b.item.state !== 'pending';
const NOBODY: ReadonlySet<string> = new Set();

/** Fold runs of tool calls into one strip, add time breaks, and decide which bubbles get tails. */
export function arrange(items: Item[], leaving = NOBODY): Block[] {
  const out: Block[] = [];
  let lastAt = 0;
  for (const item of items) {
    // Once settled, a request is told by its tool step instead. It's only there until it has folded away.
    if (item.kind === 'ask' && item.state !== 'pending') { if (leaving.has(item.id)) out.push({ type: 'item', item, tail: true }); continue; }
    if (item.at - lastAt > 20 * 60_000 && item.kind === 'user') out.push({ type: 'time', id: `time-${item.id}`, at: item.at });
    lastAt = item.at;
    const prev = out.findLast((b) => !settled(b));
    if (item.kind === 'tool') {
      if (prev?.type === 'work') prev.tools.push(item); else out.push({ type: 'work', id: `work-${item.id}`, tools: [item] });
      continue;
    }
    if (prev?.type === 'item' && prev.item.kind === item.kind) prev.tail = false;
    out.push({ type: 'item', item, tail: true });
  }
  return out;
}

const NOUNS: Record<string, [string, string, string]> = {
  Read: ['read', 'file', 'files'], Edit: ['edited', 'file', 'files'], MultiEdit: ['edited', 'file', 'files'], Changes: ['made', 'set of changes', 'sets of changes'], Write: ['wrote', 'file', 'files'],
  Bash: ['ran', 'command', 'commands'], Grep: ['ran', 'search', 'searches'], Glob: ['ran', 'search', 'searches'], WebSearch: ['ran', 'web search', 'web searches'], WebFetch: ['opened', 'page', 'pages'],
};
/** "Read 3 files, edited 1 file and ran 2 commands" */
export function summarise(tools: ToolItem[]): string {
  const groups = new Map<string, { words: [string, string, string]; things: Set<string>; n: number }>();
  for (const t of tools) {
    const words = NOUNS[t.tool] ?? ['took', 'other step', 'other steps'];
    const key = `${words[0]} ${words[1]}`;
    const g = groups.get(key) ?? { words, things: new Set(), n: 0 };
    g.n++;
    g.things.add(t.detail);
    groups.set(key, g);
  }
  const parts = [...groups.values()].map(({ words, things, n }) => { const c = words[1] === 'file' ? things.size : n; return `${words[0]} ${c} ${c === 1 ? words[1] : words[2]}`; });
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]!;
  return text[0]!.toUpperCase() + text.slice(1);
}

const DOING: Record<string, string> = { Read: 'Reading', Wrote: 'Writing', Edited: 'Editing', Deleted: 'Deleting', Moved: 'Moving', 'Changed files': 'Changing files', 'Ran a command': 'Run a command', 'Searched for': 'Searching for', Opened: 'Opening', 'Searched the web for': 'Searching the web for', 'Handed off': 'Handing off' };
/** Say "Editing" until it is true that it was edited. */
const labelOf = (t: ToolItem): string => (t.state === 'done' ? t.label : DOING[t.label] ?? t.label);

// ── Pieces ───────────────────────────────────────────────────────────────────

const Step = memo(function Step({ tool, waiting }: { tool: ToolItem; waiting: boolean }) {
  const [open, setOpen] = useState(false);
  const body = (
    <>
      <span className={`mark ${waiting ? 'waiting' : tool.state}`} aria-hidden="true">{tool.state === 'done' && <Icon name="check" size={11} />}{(tool.state === 'failed' || tool.state === 'stopped') && <Icon name="close" size={11} />}</span>
      <span className="step-label">{labelOf(tool)}</span>
      {tool.detail && <code>{tool.detail.split('\n')[0]}</code>}
      <span className="step-note">{waiting ? 'Waiting for you' : tool.state === 'failed' ? 'Failed' : tool.state === 'stopped' ? 'Not run' : ''}</span>
    </>
  );
  if (!tool.output && !tool.detail.includes('\n')) return <li><div className="step">{body}</div></li>;
  return (
    <li>
      <button type="button" className="step" aria-expanded={open} onClick={() => setOpen(!open)}>{body}<span className={`turn ${open ? 'open' : ''}`}><Icon name="chevron" size={11} /></span></button>
      {open && <pre className="output">{tool.detail.includes('\n') ? `${tool.detail}\n\n` : ''}{tool.output || 'No output'}</pre>}
    </li>
  );
});

function Work({ tools, asking }: { tools: ToolItem[]; asking: Set<string> }) {
  const [open, setOpen] = useState(false);
  const now = tools.findLast((t) => t.state === 'running');
  const failed = tools.filter((t) => t.state === 'failed').length;
  if (tools.length === 1) return <ul className="work single"><Step tool={tools[0]!} waiting={asking.has(tools[0]!.id)} /></ul>;
  return (
    <div className="work">
      <button type="button" className="work-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`mark ${now ? (asking.has(now.id) ? 'waiting' : 'running') : 'done'}`} aria-hidden="true">{!now && <Icon name="check" size={11} />}</span>
        <span className="step-label">{now ? labelOf(now) : summarise(tools)}</span>
        {now?.detail && <code>{now.detail.split('\n')[0]}</code>}
        {!now && failed > 0 && <span className="step-note">{failed} failed</span>}
        <span className={`turn ${open ? 'open' : ''}`}><Icon name="chevron" size={11} /></span>
      </button>
      {open && <ul>{tools.map((t) => <Step key={t.id} tool={t} waiting={asking.has(t.id)} />)}</ul>}
    </div>
  );
}

const Sent = memo(function Sent({ id, item, tail }: { id: string; item: UserItem; tail: boolean }) {
  const images = item.attachments.filter((a) => a.thumb);
  const files = item.attachments.filter((a) => !a.thumb);
  return (
    <div className="mine" title={`Sent with “${TRUST[item.trust].name}”`}>
      {images.map((a) => <Picture key={a.path} conversation={id} src={a.thumb} alt={a.name} />)}
      {files.map((a) => <Bubble key={a.path} mine conversation={id} className="file" says={a.name}><Icon name={a.mime === FOLDER ? 'folder' : 'file'} /> {a.name}</Bubble>)}
      {item.text && <Bubble mine conversation={id} className={tail ? 'tail' : ''} says={item.text}>{item.text}</Bubble>}
    </div>
  );
});

function Edit({ item }: { item: AskItem }) {
  const { before, after } = item.edit!;
  const lang = languageOf(item.detail);
  const lines = (text: string, type: 'add' | 'del') => (text ? text.replace(/\n$/, '').split('\n').slice(0, 400).map((l, i) => (
    <div key={type + i} className={`line ${type}`}><span className="sign">{type === 'add' ? '+' : '−'}</span><code dangerouslySetInnerHTML={{ __html: highlight(l, lang) || ' ' }} /></div>
  )) : null);
  return <div className="diff ask-diff" tabIndex={0} aria-label="Proposed change">{lines(before, 'del')}{lines(after, 'add')}</div>;
}

/** "No" with room to say what you want instead. */
function Refuse({ id, askId, label = 'No' }: { id: string; askId: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState('');
  const say = () => void attempt(engine.answer(id, askId, { type: 'deny', reason: why.trim() || undefined }));
  if (!open) return <button type="button" className="btn" onClick={() => setOpen(true)}>{label}</button>;
  return (
    <form className="refuse" onSubmit={(e) => { e.preventDefault(); say(); }}>
      <input autoFocus value={why} placeholder="What should it do instead? (optional)" aria-label="What should it do instead?" onChange={(e) => setWhy(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }} />
      <button type="submit" className="btn">Send no</button>
    </form>
  );
}

function Ask({ id, item, onGone }: { id: string; item: AskItem; onGone: (id: string) => void }) {
  const answer = (type: 'allow' | 'always') => void attempt(engine.answer(id, item.id, { type }));
  return (
    <Card conversation={id} title={item.label} answered={item.state !== 'pending'} onGone={() => onGone(item.id)}>
      <h3>{item.label}</h3>
      {item.why && <p className="ask-why">“{item.why}”</p>}
      {item.detail && <pre className="ask-detail">{item.detail}</pre>}
      {item.edit && <Edit item={item} />}
      <div className="actions">
        <button type="button" className="btn primary" data-allow onClick={() => answer('allow')}>Allow</button>
        {item.always && <button type="button" className="btn" onClick={() => answer('always')}>{item.always}</button>}
        <Refuse id={id} askId={item.id} />
      </div>
    </Card>
  );
}

function Plan({ id, item }: { id: string; item: PlanItem }) {
  return (
    <Card conversation={id} title="Plan">
      <Markdown text={item.plan || 'The plan is empty.'} />
      {item.state === 'pending' ? (
        <div className="actions">
          <button type="button" className="btn primary" data-allow onClick={() => void attempt(engine.answer(id, item.id, { type: 'allow' }))}>Approve plan</button>
          <Refuse id={id} askId={item.id} label="Change it" />
        </div>
      ) : <p className="settled">{item.state === 'allowed' ? 'You approved this plan' : item.state === 'denied' ? 'You asked for changes' : 'Not answered'}</p>}
    </Card>
  );
}

function Questions({ id, item }: { id: string; item: QuestionItem }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const answered = item.state !== 'pending';
  const [open, setOpen] = useState(!answered); // Until it has folded away.
  const answerFor = (q: string) => [...(picked[q] ?? []), other[q]?.trim()].filter(Boolean).join(', ');
  const complete = item.questions.every((q) => answerFor(q.question));
  const send = (answers: Record<string, string>) => void attempt(engine.answer(id, item.id, { type: 'answers', answers }));
  const quick = item.questions.length === 1 && !item.questions[0]!.multiSelect; // One tap is enough.
  const pick = (q: string, label: string, multi: boolean) => {
    if (quick) return send({ [q]: label });
    const now = picked[q] ?? [];
    setPicked({ ...picked, [q]: multi ? (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]) : [label] });
  };
  return (<>
    {open && <Card conversation={id} title="Question" answered={answered} onGone={() => setOpen(false)}>
      <form onSubmit={(e) => { e.preventDefault(); if (complete) send(Object.fromEntries(item.questions.map((q) => [q.question, answerFor(q.question)]))); }}>
        {item.questions.map((q) => (
          <fieldset key={q.question}>
            <legend>{q.question}</legend>
            {q.options.map((o) => (
              <button key={o.label} type="button" className="option" aria-pressed={(picked[q.question] ?? []).includes(o.label)} onClick={() => pick(q.question, o.label, q.multiSelect)}><b>{o.label}</b>{o.description && <small>{o.description}</small>}</button>
            ))}
            <input value={other[q.question] ?? ''} placeholder="Something else…" aria-label={`Another answer to: ${q.question}`} onChange={(e) => setOther({ ...other, [q.question]: e.currentTarget.value })} />
          </fieldset>
        ))}
        {(!quick || complete) && <div className="actions"><button type="submit" className="btn primary" disabled={!complete}>Send answer{item.questions.length > 1 ? 's' : ''}</button></div>}
      </form>
    </Card>}
    {answered && <div className="theirs"><Bubble conversation={id} className="tail" says={item.id}>{item.questions.map((q) => <p key={q.question}>{q.question}</p>)}</Bubble></div>}
    {answered && item.answers && <div className="mine" title={item.trust && `Sent with “${TRUST[item.trust].name}”`}><Bubble mine conversation={id} className="tail" says={item.id}>{Object.values(item.answers).join('\n')}</Bubble></div>}
  </>);
}

function View({ id, item, tail, onGone }: { id: string; item: Exclude<Item, ToolItem | AgentItem>; tail: boolean; onGone: (id: string) => void }) {
  switch (item.kind) {
    case 'user': return <Sent id={id} item={item} tail={tail} />;
    case 'ask': return <Ask id={id} item={item} onGone={onGone} />;
    case 'plan': return <Plan id={id} item={item} />;
    case 'question': return <Questions id={id} item={item} />;
    case 'note': return (
      <p className={`note ${item.tone}`}>{item.text}
        {item.action === 'sign-in' && <button type="button" className="btn" onClick={() => void runInTerminal(id, MAKERS[item.maker ?? 'claude'].signIn)}>Sign in</button>}
      </p>
    );
  }
}

// ── The thread ───────────────────────────────────────────────────────────────

const NONE: Item[] = [];

export function Thread({ conversation: c }: { conversation: Conversation }) {
  const items = useStore((s) => s.items[c.id]) ?? NONE;
  /** The requests that were up when you last looked. Once answered, each stays until it has folded away. */
  const [up, setUp] = useState(NOBODY);
  const gone = useCallback((ask: string) => { setUp((was) => new Set([...was].filter((x) => x !== ask))); }, []);
  const blocks = useMemo(() => arrange(items, up), [items, up]);
  const asking = useMemo(() => new Set(items.flatMap((i) => (i.kind === 'ask' && i.state === 'pending' ? [i.id.replace(/^ask-/, '')] : []))), [items]);
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [back, setBack] = useState(false);

  // Follow new messages only while you are at the bottom. Reading back is never interrupted.
  const lastTop = useRef(0);
  /** How far the end is from what you see. New messages add to it, and then it glides to nothing. */
  const away = useRef({ now: 0, speed: 0, to: 0, frame: 0, last: 0 }).current;
  const toGo = () => { const el = box.current!; return el.scrollHeight - el.clientHeight - el.scrollTop; };
  const stop = () => { cancelAnimationFrame(away.frame); away.frame = away.now = away.speed = 0; };
  const place = () => { const el = box.current!; el.scrollTop = el.scrollHeight - el.clientHeight - away.now; lastTop.current = el.scrollTop; };
  /** New text can land after you scroll up but before the scroll event does, so check where we really are. */
  const moved = (by: number, spare: number) => box.current!.scrollTop < lastTop.current - by && toGo() > away.now + spare;
  const step = (time: number) => {
    away.frame = 0;
    if (!pinned.current || moved(1, 1)) { stop(); return; }
    pull(away, 13, since(away.last, time));
    away.last = time;
    if (away.now < 0.5 && Math.abs(away.speed) < 12) stop(); else away.frame = requestAnimationFrame(step);
    place();
  };
  const toEnd = (how: 'glide' | 'at once') => {
    if (how === 'at once' || stillness.matches || document.hidden) { stop(); place(); return; }
    away.now = Math.min(Math.max(toGo(), 0), box.current!.clientHeight); // From far away, only the last stretch.
    if (away.now >= 0.5 && !away.frame) { away.last = performance.now(); away.frame = requestAnimationFrame(step); }
    place();
  };
  useLayoutEffect(() => {
    const waiting = items.filter((i) => i.kind === 'ask' && i.state === 'pending').map((i) => i.id);
    if (!isShowing(c.id)) setUp(new Set(waiting)); else if (waiting.length) setUp((was) => (waiting.every((x) => was.has(x)) ? was : new Set([...was, ...waiting])));
  }, [items, c.id]);
  useLayoutEffect(() => {
    if (!isShowing(c.id)) { pinned.current = true; setBack(false); toEnd('at once'); return; }
    if (items.at(-1)?.kind === 'user') pinned.current = true; else if (moved(4, 60)) pinned.current = false;
    if (pinned.current) toEnd('glide');
  }, [items, c.status, c.id]);
  const loaded = useStore((s) => s.items[c.id] !== undefined);
  useLayoutEffect(() => { if (loaded) nowShowing(c.id); return () => { nowShowing(null); }; }, [c.id, loaded]);
  useEffect(() => {
    const el = box.current!, inner = el.firstElementChild!;
    let shape = '';
    const watch = new ResizeObserver(() => {
      const was = shape;
      shape = `${el.clientWidth} ${el.clientHeight}`;
      if (moved(4, 60)) pinned.current = false;
      if (!pinned.current) return;
      // A bubble that's growing and a window that's changing shape are smooth already, so stay right with them. Something like a picture that has just loaded isn't.
      if (!growing.size && shape === was) { toEnd('glide'); return; }
      away.now = Math.max(Math.min(away.now, toGo()), 0); // The message box shrinking makes room, so there's less far to go.
      place();
    });
    watch.observe(el);
    watch.observe(inner);
    return () => { watch.disconnect(); stop(); };
  }, []);

  const last = items.at(-1);
  const busy = c.status === 'working' && !(last?.kind === 'agent' && last.streaming) && !(last?.kind === 'tool' && last.state === 'running');
  // It's still "working" for a moment after its last words. Only show the dots if there turns out to be more.
  const said = busy && last?.kind === 'agent' ? last.id : null;
  const [more, setMore] = useState<string | null>(null);
  useEffect(() => { if (said) { const t = setTimeout(() => { setMore(said); }, 600); return () => clearTimeout(t); } }, [said]);
  const typing = busy && (!said || more === said);
  let replies = 0;

  return (
    <div className="thread-wrap">
      <div className="thread" ref={box} tabIndex={-1} role="log" aria-live="off" aria-label="Messages"
        onWheel={(e) => { if (e.deltaY < 0) { cancelAnimationFrame(away.frame); away.frame = away.speed = 0; } }}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) { pinned.current = true; lastTop.current = el.scrollTop; }
          else if (el.scrollTop < lastTop.current - 4) pinned.current = false; // You moved, rather than the text growing.
          setBack(!pinned.current);
        }}>
        <div className="thread-inner">
          {!items.length && <div className="hello"><h2>What should we build?</h2><p>Your messages go to {MAKERS[makerOf(c.model)][makerOf(c.model) === 'claude' ? 'runs' : 'name']}, working in <code>{c.cwd}</code>. Drop in files or paste a screenshot any time.</p></div>}
          {[...blocks, ...(typing ? ['typing' as const] : [])].map((b, i) => {
            // Replies are told apart by their number, so that the dots and the words that take their place are one and the same bubble.
            if (b === 'typing') return <Reply key={`${c.id}-${replies}`} conversation={c.id} text="" tail />;
            if (b.type === 'time') { const t = threadTime(b.at); return <p key={b.id} className="time"><b>{t.day}</b> {t.time}</p>; }
            if (b.type === 'work') return <Work key={b.id} tools={b.tools} asking={asking} />;
            const { item, tail } = b;
            if (item.kind === 'agent') return <Reply key={`${c.id}-${replies++}`} conversation={c.id} text={item.text} tail={tail && !(typing && i === blocks.length - 1)} />;
            return <View key={item.id} id={c.id} item={item} tail={tail} onGone={gone} />;
          })}
        </div>
      </div>
      {back && <button type="button" className="to-end" aria-label="Jump to latest" title="Jump to latest" onClick={() => { pinned.current = true; toEnd('glide'); }}><Icon name="down" size={18} /></button>}
      <p className="sr-only" role="status">{c.status === 'working' ? 'Working' : c.status === 'needs-you' ? 'Needs your answer' : last?.kind === 'note' ? last.text : ''}</p>
    </div>
  );
}
