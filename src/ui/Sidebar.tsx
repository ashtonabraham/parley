import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { BLACK, WHITE, type Conversation } from '../shared/types.ts';
import { ContextMenu, Globe, Icon, listTime, Menu, projectName, RenameField, stillness, TRUST, type MenuOption } from './bits.tsx';
import { playSnap, warmUp } from './snap.ts';
import { COLORS, globeColor } from './globe.ts';
import { attempt, engine, found, newConversation, select, setState, shell, useStore } from './store.ts';
import { SunMoon } from './SunMoon.tsx';
import { switchTheme, useDark } from './theme.ts';

export function NewButton({ children, className, label = 'New conversation' }: { children: React.ReactNode; className: string; label?: string }) {
  const conversations = useStore((s) => s.conversations);
  const recent = useMemo<MenuOption[]>(() => [...new Set(conversations.map((c) => c.cwd))].slice(0, 6)
    .map((cwd) => ({ value: cwd, label: projectName(cwd), about: cwd, lead: <span className="menu-icon"><Icon name="folder" /></span> })), [conversations]);
  if (!recent.length) return <button type="button" className={className} aria-label={label} title={label} onClick={() => void newConversation()}>{children}</button>;
  return (
    <Menu label={label} className={className} options={[...recent, { value: '', label: 'Choose another folder…', lead: <span className="menu-icon"><Icon name="plus" /></span> }]}
      onPick={(cwd) => void newConversation(cwd || undefined)}>{children}</Menu>
  );
}

const ProjectDot = ({ color }: { color: number }) => { const { light, dark } = globeColor(color); return <i className={`project-dot ${color === BLACK ? 'black' : color === WHITE ? 'white' : ''}`} style={{ ['--light' as string]: light, ['--dark' as string]: dark }} />; };

/**
 * Colors for a conversation's project. The menu stays open so you can try a few. The check moves to each one
 * you pick, which matters because the globe of the conversation you're in is always white.
 */
function ProjectColors({ c }: { c: Conversation }) {
  const conversations = useStore((s) => s.conversations);
  const title = `Color for ${projectName(c.cwd)}`;
  return (
    <div className="colors" role="group" aria-label={title}>
      <p title={c.cwd}>{title}</p>
      {COLORS.map(({ name, place }) => {
        const other = conversations.find((o) => o.cwd !== c.cwd && o.color === place);
        const label = other ? `${name}, used by ${projectName(other.cwd)}` : name;
        return <button key={name} type="button" role="menuitemradio" aria-checked={c.color === place} aria-label={label} title={label} onClick={() => void attempt(engine.setColor(c.id, place))}><ProjectDot color={place} /></button>;
      })}
    </div>
  );
}

function Row({ c, selected }: { c: Conversation; selected: boolean }) {
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const save = (title: string | null) => { setEditing(false); if (title) void attempt(engine.rename(c.id, title)); };

  const main = useRef<HTMLButtonElement>(null);
  const keep = () => { flushSync(() => setRemoving(false)); main.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!removing) return;
    // Going to another conversation, or anywhere else, means you aren't deleting this one.
    const away = (e: MouseEvent) => { if (!main.current?.parentElement?.contains(e.target as Node)) setRemoving(false); };
    window.addEventListener('mousedown', away);
    return () => window.removeEventListener('mousedown', away);
  }, [removing]);

  return (
    <li data-id={c.id} className={`row ${selected ? 'selected' : ''} ${menu ? 'menu-open' : ''} ${removing ? 'asking' : ''}`} onContextMenu={(e) => { if (editing || removing) return; e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }); }}>
      {selected && <i className="highlight" />}
      <button type="button" ref={main} className="row-main" inert={removing} aria-current={selected ? 'true' : undefined} onClick={() => void select(c.id)} onDoubleClick={() => setEditing(true)}>
        <span className={`dot ${c.status === 'needs-you' ? 'needs' : c.unread && !selected ? 'unread' : ''}`} />
        <span className="face">
          <Globe color={c.color} working={c.status === 'working'} selected={selected} />
          {/* "Ask first" is the usual, so it has none. The others are always here, so they can grow and shrink. */}
          {(['edits', 'plan', 'anything'] as const).map((t) => <i key={t} className={`badge ${c.trust === t ? 'on' : ''}`} role="img" aria-label={TRUST[t].name} title={TRUST[t].name} aria-hidden={c.trust !== t}><Icon name={t} size={12} /></i>)}
        </span>
        <span className="row-text">
          <span className="row-top">
            {editing ? <RenameField title={c.title} onDone={save} />
              : <b title={c.title}>{c.title}</b>}
          </span>
          <span className="row-project"><span>{projectName(c.cwd)}</span><time>{listTime(c.updatedAt)}</time></span>
          <span className="row-preview">
            {c.status === 'needs-you' ? <em>Needs your answer</em> : c.status === 'working' ? 'Working' : c.preview || 'No messages yet'}
          </span>
        </span>
      </button>
      {/* The question takes the place of what was in the box, so the box and the list around it stay put. */}
      {removing && (
        <div className="row-confirm" role="group" aria-label={`Delete ${c.title}?`} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); keep(); } }}>
          <b>Are you sure you want to delete?</b>
          <span>Your project files stay as they are.</span>
          <div><button type="button" className="btn" autoFocus onClick={keep}>Keep</button>
            <button type="button" className="btn danger" onClick={() => void attempt(engine.remove(c.id))}>Delete</button></div>
        </div>
      )}
      {!editing && !removing && <button type="button" className="row-more" aria-label={`Options for ${c.title}`} aria-haspopup="menu" aria-expanded={!!menu}
        onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4 }); }}><Icon name="more" size={16} /></button>}
      {menu && <ContextMenu at={menu} label={`Options for ${c.title}`} options={[{ value: 'rename', label: 'Rename' }, { value: 'delete', label: 'Delete', danger: true }]}
        onPick={(v) => (v === 'rename' ? setEditing(true) : setRemoving(true))} onClose={() => setMenu(null)}><ProjectColors c={c} /></ContextMenu>}
    </li>
  );
}

export const Dots = () => <span className="dots" aria-hidden="true"><i /><i /><i /></span>;

const ACCENTS = { blue: 'Blue', purple: 'Purple', pink: 'Pink', orange: 'Orange', green: 'Green', teal: 'Teal', graphite: 'Graphite', black: 'Black', white: 'White' };
type Accent = keyof typeof ACCENTS;
function savedAccent(): Accent { try { const a = localStorage.getItem('accent'); return a && Object.hasOwn(ACCENTS, a) ? a as Accent : 'blue'; } catch { return 'blue'; } }
document.documentElement.dataset.accent = savedAccent(); // Before anything is drawn, so it never flashes blue.

function AccentMenu() {
  const [accent, setAccent] = useState(savedAccent);
  const pick = (a: Accent) => {
    setAccent(a);
    document.documentElement.dataset.accent = a;
    try { localStorage.setItem('accent', a); } catch { /* It still changes for now. */ }
  };
  return (
    <Menu label="Color theme" className="icon-btn" up value={accent} onPick={(a) => pick(a as Accent)}
      options={Object.entries(ACCENTS).map(([value, label]) => ({ value, label, lead: <i className="swatch" data-accent={value} /> }))}><i className="swatch" data-accent={accent} /></Menu>
  );
}

function ThemeButton() {
  const dark = useDark();
  const next = dark ? 'light' : 'dark';
  return <button type="button" className="icon-btn" aria-label={`Switch to ${next}`} title={`Switch to ${next}`} data-theme-button onPointerEnter={warmUp} onClick={() => { playSnap(); void attempt(switchTheme()); }}><SunMoon sun={dark} /></button>;
}

const ARRIVING = 'arriving';
const GLIDE = 'cubic-bezier(0.32, 0.72, 0, 1)';

/**
 * The colored box glides from the conversation you were in to the one you chose.
 * The further it has to go the less time it takes, so a long way never feels slow.
 */
function useGlide(selected: string | null) {
  const list = useRef<HTMLUListElement>(null);
  const last = useRef<{ id: string | null; from: number; glide?: Animation }>({ id: null, from: 0 });
  useLayoutEffect(() => {
    const ul = list.current!;
    const { id, from, glide } = last.current;
    last.current = { id: selected, from: 0 };
    const row = (of: string | null) => ul.querySelector<HTMLElement>(`[data-id="${of}"]`);
    const was = row(id), now = row(selected);
    if (!was || !now || stillness.matches) return;
    ul.classList.add('gliding'); // Before anything is measured, or the text would change color at once.
    if (now.getAnimations().some((a) => a.id === ARRIVING)) {
      // A new conversation brings its own colored box along, so the old one fades where it is.
      const fade = was.animate({ backgroundColor: ['var(--accent)', 'transparent'] }, { duration: 200, easing: 'ease-out' });
      last.current = { id: selected, from: 0, glide: fade };
      fade.onfinish = () => { if (last.current.glide === fade) ul.classList.remove('gliding'); };
      return;
    }
    const unfinished = from * (1 - (glide?.effect!.getComputedTiming().progress ?? 1)); // You chose again before it arrived.
    const distance = was.offsetTop + unfinished - now.offsetTop;
    const start = Math.sign(distance) * Math.min(Math.abs(distance), ul.clientHeight);
    const next = now.querySelector('.highlight')!.animate([{ transform: `translateY(${start}px)` }, { transform: 'none' }], { duration: Math.max(180, 340 - Math.abs(start) * 0.3), easing: GLIDE });
    last.current = { id: selected, from: start, glide: next };
    next.onfinish = () => { if (last.current.glide === next) ul.classList.remove('gliding'); };
  }, [selected]);
  return list;
}

/** A new conversation slides in from the top of the list, and pushes the others down. */
function useArrivals(list: React.RefObject<HTMLUListElement | null>, conversations: Conversation[], searching: boolean) {
  const ready = useStore((s) => s.ready);
  const known = useRef<Set<string>>(undefined);
  useLayoutEffect(() => {
    const before = known.current;
    if (ready) known.current = new Set(conversations.map((c) => c.id));
    const ul = list.current!, first = ul.firstElementChild as HTMLElement | null;
    if (!before || searching || !first || before.has(first.dataset.id!) || stillness.matches) return;
    // If you had scrolled down, that's part of the same movement.
    const by = Math.min(first.offsetHeight + ul.scrollTop, ul.clientHeight);
    ul.scrollTop = 0;
    for (const row of ul.children as HTMLCollectionOf<HTMLElement>) {
      if (row.offsetTop - by > ul.clientHeight) break;
      // Added to any slide that's still going, so two in a row are one smooth movement.
      row.animate({ transform: [`translateY(${-by}px)`, 'none'] }, { id: before.has(row.dataset.id!) ? '' : ARRIVING, duration: 380, easing: GLIDE, composite: 'add' });
    }
  }, [conversations, ready]);
}

/** Shows some other conversations. The ones that stay slide to their new places, and the others fade in. */
function relist(ul: HTMLUListElement, change: () => void) {
  const rows = () => [...ul.children] as HTMLElement[], top = (row: HTMLElement) => row.getBoundingClientRect().top;
  const were = new Map(rows().map((row) => [row.dataset.id, top(row)]));
  flushSync(change);
  ul.scrollTop = 0;
  if (stillness.matches) return;
  for (const row of rows()) {
    for (const a of row.getAnimations()) a.cancel(); // It carries on from where it got to.
    if (row.offsetTop > ul.clientHeight) break;
    const was = were.get(row.dataset.id);
    if (was === undefined) row.animate({ opacity: [0, 1] }, { delay: 140, duration: 220, easing: 'ease-out', fill: 'backwards' }); // Once the others have mostly passed.
    else row.animate({ transform: [`translateY(${Math.min(was - top(row), ul.clientHeight)}px)`, 'none'] }, { duration: 320, easing: GLIDE });
  }
}

/** Chooses one project to list. It's only there when there's more than one. */
function ProjectFilter({ late, onPick }: { late: boolean; onPick: (project: string | null) => void }) {
  const conversations = useStore((s) => s.conversations);
  const project = useStore((s) => s.project);
  const box = useRef<HTMLDivElement>(null);
  const projects = useMemo(() => [...new Map(conversations.toReversed().map((c) => [c.cwd, c.color]))].reverse().map(([cwd, color]) => ({ cwd, color, name: projectName(cwd) })), [conversations]);
  const several = projects.length > 1;
  useLayoutEffect(() => {
    // Your second project brings it in, as a new conversation is pushing the list down.
    if (several && late && !stillness.matches) box.current!.animate({ marginBottom: [`${-box.current!.offsetHeight}px`, '0px'], opacity: [0, 1] }, { duration: 380, easing: GLIDE });
  }, [several]);
  if (!several) return null;
  const news = (all: Conversation[]) => (all.some((c) => c.status === 'needs-you') ? 'Needs your answer' : all.some((c) => c.unread) ? 'Something new' : undefined);
  const hidden = project === null ? undefined : news(conversations.filter((c) => c.cwd !== project));
  const chosen = projects.find((p) => p.cwd === project);
  const all = <i className="project-dots">{projects.slice(0, 3).map((p) => <ProjectDot key={p.cwd} color={p.color} />)}</i>;
  return (
    <div className="filter" ref={box}>
      <Menu label="Filter by project" className="filter-button" value={project ?? ''} onPick={(cwd) => onPick(cwd || null)}
        options={[{ value: '', label: 'All projects', lead: all }, ...projects.map((p) => ({
          value: p.cwd, label: p.name, lead: <i className="project-dots"><ProjectDot color={p.color} /></i>,
          about: news(conversations.filter((c) => c.cwd === p.cwd)) ?? (projects.some((o) => o !== p && o.name === p.name) ? p.cwd : undefined), // Two can share a name.
        }))]}>
        {chosen ? <ProjectDot color={chosen.color} /> : all}<span>{chosen?.name ?? 'All projects'}</span>
        {hidden && <i className={`dot ${hidden === 'Something new' ? 'unread' : 'needs'}`} role="img" aria-label={`${hidden} in another project`} title={`${hidden} in another project`} />}
        <Icon name="down" size={12} />
      </Menu>
    </div>
  );
}

export function Sidebar() {
  const conversations = useStore((s) => s.conversations);
  const selected = useStore((s) => s.selected);
  const query = useStore((s) => s.query);
  const setQuery = (query: string): void => setState({ query });
  const [searching, setSearching] = useState(false);
  const open = useStore((s) => s.sidebar);
  const field = useRef<HTMLInputElement>(null);
  const list = useGlide(selected);
  useEffect(() => { if (searching) field.current?.focus({ preventScroll: true }); }, [searching]);
  const project = useStore((s) => s.project);
  const late = useRef(false);
  useEffect(() => { late.current = true; }, []);
  const shown = useMemo(() => found({ conversations, project, query }), [conversations, project, query]);
  const q = query.trim();
  useArrivals(list, conversations, !!q);
  return (
    <nav className="sidebar" aria-label="Conversations" inert={!open}>
      <div className="sidebar-top drag">
        <div className={`search ${searching ? 'open' : ''}`}>
          <button type="button" aria-label="Search" title="Search (⌘K)" aria-expanded={searching} onClick={() => { if (searching) field.current?.focus(); else setSearching(true); }}><Icon name="search" size={15} /></button>
          <input ref={field} type="search" tabIndex={searching ? 0 : -1} placeholder="Search" aria-label="Search conversations" value={query} onChange={(e) => setQuery(e.currentTarget.value)}
            onBlur={() => { if (!query) setSearching(false); }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { setQuery(''); setSearching(false); }
              if (e.key === 'Enter' && shown[0]) { void select(shown[0].id); setQuery(''); setSearching(false); document.getElementById('composer')?.focus(); }
            }} />
        </div>
        <NewButton className="icon-btn"><Icon name="newProject" size={22} /></NewButton>
      </div>
      <ProjectFilter late={late.current} onPick={(next) => relist(list.current!, () => setState({ project: next }))} />
      <ul ref={list}>{shown.map((c) => <Row key={c.id} c={c} selected={c.id === selected} />)}</ul>
      {q && !shown.length && <p className="empty">Nothing matches “{query}”{project !== null && ` in ${projectName(project)}`}.</p>}
      <div className="sidebar-foot">{shell.canSetTheme && <ThemeButton />}<AccentMenu /></div>
    </nav>
  );
}
