import { createRef, memo, PureComponent, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentItem, AskItem, Conversation, Item, PlanItem, QuestionItem, ToolItem, UserItem } from '../shared/types.ts';
import { FOLDER } from '../shared/types.ts';
import { Icon, stillness, threadTime, TRUST } from './bits.tsx';
import { highlight, languageOf, Markdown } from './markdown.tsx';
import { Dots } from './Sidebar.tsx';
import { attempt, engine, runInTerminal, useStore } from './store.ts';

// ── Shaping ──────────────────────────────────────────────────────────────────

type Block = { type: 'item'; item: Exclude<Item, ToolItem>; tail: boolean } | { type: 'work'; id: string; tools: ToolItem[] } | { type: 'time'; id: string; at: number };

/** Fold runs of tool calls into one strip, add time breaks, and decide which bubbles get tails. */
export function arrange(items: Item[]): Block[] {
  const out: Block[] = [];
  let lastAt = 0;
  for (const item of items) {
    // Once settled, a request is told by its tool step instead.
    if (item.kind === 'ask' && item.state !== 'pending') continue;
    if (item.at - lastAt > 20 * 60_000 && item.kind === 'user') out.push({ type: 'time', id: `time-${item.id}`, at: item.at });
    lastAt = item.at;
    const prev = out.at(-1);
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
  Read: ['read', 'file', 'files'], Edit: ['edited', 'file', 'files'], MultiEdit: ['edited', 'file', 'files'], Write: ['wrote', 'file', 'files'],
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

const DOING: Record<string, string> = { Read: 'Reading', Wrote: 'Writing', Edited: 'Editing', 'Searched for': 'Searching for', Opened: 'Opening', 'Searched the web for': 'Searching the web for', 'Handed off': 'Handing off' };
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

const Bubble = memo(function Bubble({ item, tail }: { item: UserItem; tail: boolean }) {
  const images = item.attachments.filter((a) => a.thumb);
  const files = item.attachments.filter((a) => !a.thumb);
  return (
    <div className="mine" title={`Sent with “${TRUST[item.trust].name}”`}>
      {images.map((a) => <img key={a.path} className="shot" src={a.thumb} alt={a.name} />)}
      {files.map((a) => <div key={a.path} className="bubble file"><Icon name={a.mime === FOLDER ? 'folder' : 'file'} /> {a.name}</div>)}
      {item.text && <div className={`bubble ${tail ? 'tail' : ''}`}>{item.text}</div>}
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

function Card({ children, title }: { children: ReactNode; title: string }) {
  return <section className="card" aria-label={title}>{children}</section>;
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

function Ask({ id, item }: { id: string; item: AskItem }) {
  const answer = (type: 'allow' | 'always') => void attempt(engine.answer(id, item.id, { type }));
  return (
    <Card title={item.label}>
      <h3>{item.label}</h3>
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
    <Card title="Plan">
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
  if (item.state !== 'pending') {
    return (
      <>
        <div className="theirs"><div className="bubble tail">{item.questions.map((q) => <p key={q.question}>{q.question}</p>)}</div></div>
        {item.answers && <div className="mine" title={item.trust && `Sent with “${TRUST[item.trust].name}”`}><div className="bubble tail">{Object.values(item.answers).join('\n')}</div></div>}
      </>
    );
  }
  const answerFor = (q: string) => [...(picked[q] ?? []), other[q]?.trim()].filter(Boolean).join(', ');
  const complete = item.questions.every((q) => answerFor(q.question));
  const send = (answers: Record<string, string>) => void attempt(engine.answer(id, item.id, { type: 'answers', answers }));
  const quick = item.questions.length === 1 && !item.questions[0]!.multiSelect; // One tap is enough.
  const pick = (q: string, label: string, multi: boolean) => {
    if (quick) return send({ [q]: label });
    const now = picked[q] ?? [];
    setPicked({ ...picked, [q]: multi ? (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]) : [label] });
  };
  return (
    <Card title="Question">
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
    </Card>
  );
}

/** How hard a bubble is pulled to its new size: higher is quicker. */
const PULL = 26;

/**
 * What the agent says. Until there are words it's three dots, and then the same
 * bubble grows to fit them as they come. (A class, because only a class can
 * look at the bubble just before it changes.)
 */
class Reply extends PureComponent<{ text: string; tail: boolean }, { dots: boolean }> {
  static getDerivedStateFromProps({ text }: { text: string }) { return text.trim() ? null : { dots: true }; }
  override state = { dots: false };
  box = createRef<HTMLDivElement>();
  /** While it's growing: how big it is, how fast that's changing, how big it needs to be, and how much of that is padding. */
  size: Record<'width' | 'height', { now: number; speed: number; to: number; padding: number }> | undefined;
  frame = 0;
  last = 0;
  leaving = 0;

  override getSnapshotBeforeUpdate(): DOMRect { return this.box.current!.getBoundingClientRect(); }

  override componentDidUpdate(prev: { text: string }, _: unknown, before: DOMRect): void {
    const box = this.box.current!, words = box.querySelector<HTMLElement>('.md');
    if (!words || prev.text === this.props.text) return;
    if (stillness.matches || document.hidden) { this.settle(); this.setState({ dots: false }); return; }
    if (!prev.text.trim()) {
      box.querySelector('.dots')?.animate({ opacity: [1, 0] }, { duration: 100, fill: 'forwards' });
      words.animate({ opacity: [0, 1] }, { delay: 60, duration: 180, easing: 'ease-out', fill: 'backwards' });
      this.leaving = window.setTimeout(() => { this.setState({ dots: false }); }, 120);
    }
    // The words are laid out once, at the size they need, so they never re-wrap as the bubble catches up.
    const size = this.size;
    this.settle();
    const after = box.getBoundingClientRect(), inside = words.getBoundingClientRect();
    if (!size && after.width === before.width && after.height === before.height) return;
    const side = (name: 'width' | 'height') => ({ now: before[name], speed: size?.[name].speed ?? 0, to: after[name], padding: after[name] - inside[name] });
    this.size = { width: side('width'), height: side('height') };
    words.style.width = `${inside.width}px`;
    box.dataset.growing = '';
    this.draw();
    if (!size) this.last = performance.now();
    this.frame = requestAnimationFrame(this.grow);
  }

  /** A spring that never overshoots. It keeps its speed when more words come, so there's one smooth movement and not one for each. */
  grow = (time: number): void => {
    const t = Math.min(Math.max(time - this.last, 0), 32) / 1000, fade = Math.exp(-PULL * t); // After a hiccup it carries on, and doesn't jump.
    this.last = time;
    for (const s of Object.values(this.size!)) {
      const away = s.now - s.to, push = (s.speed + PULL * away) * t;
      s.now = s.to + (away + push) * fade;
      s.speed = (s.speed - PULL * push) * fade;
    }
    if (Object.values(this.size!).every((s) => Math.abs(s.now - s.to) < 0.3 && Math.abs(s.speed) < 12)) { this.settle(); return; }
    this.draw();
    this.frame = requestAnimationFrame(this.grow);
  };

  /** Words it hasn't reached yet fade out towards its edge. The closer it gets to its new size, the narrower the fade. */
  draw(): void {
    const box = this.box.current!, { width, height } = this.size!;
    const fade = (s: typeof width, way: string) => { const edge = s.now - s.padding; return `linear-gradient(to ${way}, #000 ${edge - Math.min(Math.max(s.to - s.now, 0), 32)}px, transparent ${edge}px)`; };
    box.style.width = `${width.now}px`;
    box.style.height = `${height.now}px`;
    box.querySelector<HTMLElement>('.md')!.style.maskImage = `${fade(width, 'right')}, ${fade(height, 'bottom')}`;
  }

  /** Done growing: back to being as big as what's in it. */
  settle(): void {
    cancelAnimationFrame(this.frame);
    this.size = undefined;
    const box = this.box.current!;
    delete box.dataset.growing;
    for (const e of [box, box.querySelector('.md')]) e?.removeAttribute('style');
  }

  override componentWillUnmount(): void { cancelAnimationFrame(this.frame); window.clearTimeout(this.leaving); }

  override render() {
    const { text, tail } = this.props;
    return <div className="theirs"><div ref={this.box} className={`bubble ${tail ? 'tail' : ''}`}>{text.trim() && <Markdown text={text} />}{this.state.dots && <Dots />}</div></div>;
  }
}

function View({ id, item, tail }: { id: string; item: Exclude<Item, ToolItem | AgentItem>; tail: boolean }) {
  switch (item.kind) {
    case 'user': return <Bubble item={item} tail={tail} />;
    case 'ask': return <Ask id={id} item={item} />;
    case 'plan': return <Plan id={id} item={item} />;
    case 'question': return <Questions id={id} item={item} />;
    case 'note': return (
      <p className={`note ${item.tone}`}>{item.text}
        {item.action === 'sign-in' && <button type="button" className="btn" onClick={() => void runInTerminal(id, 'claude auth login')}>Sign in</button>}
      </p>
    );
  }
}

// ── The thread ───────────────────────────────────────────────────────────────

const NONE: Item[] = [];

export function Thread({ conversation: c }: { conversation: Conversation }) {
  const items = useStore((s) => s.items[c.id]) ?? NONE;
  const blocks = useMemo(() => arrange(items), [items]);
  const asking = useMemo(() => new Set(items.flatMap((i) => (i.kind === 'ask' && i.state === 'pending' ? [i.id.replace(/^ask-/, '')] : []))), [items]);
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [away, setAway] = useState(false);

  // Follow new messages only while you are at the bottom. Reading back is never interrupted.
  const lastTop = useRef(0);
  const toEnd = () => { const el = box.current; if (el) { el.scrollTop = el.scrollHeight; lastTop.current = el.scrollTop; } };
  const follow = () => {
    // New text can land after you scroll up but before the scroll event does, so check where we really are.
    const el = box.current!;
    if (el.scrollTop < lastTop.current - 4 && el.scrollHeight - el.scrollTop - el.clientHeight > 60) pinned.current = false;
    if (pinned.current) toEnd();
  };
  useLayoutEffect(() => { if (items.at(-1)?.kind === 'user') { pinned.current = true; toEnd(); } else follow(); }, [items, c.status]);
  useLayoutEffect(() => { pinned.current = true; setAway(false); toEnd(); }, [c.id]);
  useEffect(() => {
    const watch = new ResizeObserver(follow);
    watch.observe(box.current!);
    watch.observe(box.current!.firstElementChild!); // Images take up room only once they've loaded.
    return () => watch.disconnect();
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
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) { pinned.current = true; lastTop.current = el.scrollTop; }
          else if (el.scrollTop < lastTop.current - 4) pinned.current = false; // You moved, rather than the text growing.
          setAway(!pinned.current);
        }}>
        <div className="thread-inner">
          {!items.length && <div className="hello"><h2>What should we work on?</h2><p>Your messages go to Claude Code, working in <code>{c.cwd}</code>. Drop in files or paste a screenshot any time.</p></div>}
          {[...blocks, ...(typing ? ['typing' as const] : [])].map((b, i) => {
            // Replies are told apart by their number, so that the dots and the words that take their place are one and the same bubble.
            if (b === 'typing') return <Reply key={`${c.id}-${replies}`} text="" tail />;
            if (b.type === 'time') { const t = threadTime(b.at); return <p key={b.id} className="time"><b>{t.day}</b> {t.time}</p>; }
            if (b.type === 'work') return <Work key={b.id} tools={b.tools} asking={asking} />;
            const { item, tail } = b;
            if (item.kind === 'agent') return <Reply key={`${c.id}-${replies++}`} text={item.text} tail={tail && !(typing && i === blocks.length - 1)} />;
            return <View key={item.id} id={c.id} item={item} tail={tail} />;
          })}
        </div>
      </div>
      {away && <button type="button" className="to-end" aria-label="Jump to latest" title="Jump to latest" onClick={() => { pinned.current = true; toEnd(); }}><Icon name="down" size={18} /></button>}
      <p className="sr-only" role="status">{c.status === 'working' ? 'Working' : c.status === 'needs-you' ? 'Needs your answer' : last?.kind === 'note' ? last.text : ''}</p>
    </div>
  );
}
