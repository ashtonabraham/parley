import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Conversation } from '../shared/types.ts';
import { ContextMenu, Globe, Icon, listTime, Menu, projectName, RenameField, stillness, TRUST, type MenuOption } from './bits.tsx';
import { playSnap, warmUp } from './snap.ts';
import { attempt, engine, newConversation, select, shell, useStore } from './store.ts';
import { SunMoon } from './SunMoon.tsx';
import { darkQuery, setTheme } from './theme.ts';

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
          {/* "Ask first" is the usual, so it has none. The other two are always here, so they can grow and shrink. */}
          {(['edits', 'plan'] as const).map((t) => <i key={t} className={`badge ${c.trust === t ? 'on' : ''}`} role="img" aria-label={TRUST[t].name} title={TRUST[t].name} aria-hidden={c.trust !== t}><Icon name={t} size={12} /></i>)}
        </span>
        <span className="row-text">
          <span className="row-top">
            {editing ? <RenameField title={c.title} onDone={save} />
              : <b>{c.title}</b>}
            <time>{listTime(c.updatedAt)}</time>
          </span>
          <span className="row-project">{projectName(c.cwd)}</span>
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
      {menu && <ContextMenu at={menu} label={`Options for ${c.title}`} options={[{ value: 'rename', label: 'Rename' }, { value: 'delete', label: 'Delete…', danger: true }]}
        onPick={(v) => (v === 'rename' ? setEditing(true) : setRemoving(true))} onClose={() => setMenu(null)} />}
    </li>
  );
}

export const Dots = () => <span className="dots" aria-hidden="true"><i /><i /><i /></span>;

const ACCENTS = { blue: 'Blue', purple: 'Purple', pink: 'Pink', orange: 'Orange', green: 'Green', teal: 'Teal', graphite: 'Graphite' };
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
  const [dark, setDark] = useState(darkQuery.matches);
  useEffect(() => {
    const onChange = () => setDark(darkQuery.matches);
    darkQuery.addEventListener('change', onChange);
    return () => darkQuery.removeEventListener('change', onChange);
  }, []);
  const next = dark ? 'light' : 'dark';
  return <button type="button" className="icon-btn" aria-label={`Switch to ${next}`} title={`Switch to ${next}`} onPointerEnter={warmUp} onClick={() => { playSnap(); void attempt(setTheme(next)); }}><SunMoon sun={dark} /></button>;
}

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
    const unfinished = from * (1 - (glide?.effect!.getComputedTiming().progress ?? 1)); // You chose again before it arrived.
    const distance = was.offsetTop + unfinished - now.offsetTop;
    const start = Math.sign(distance) * Math.min(Math.abs(distance), ul.clientHeight);
    const next = now.querySelector('.highlight')!.animate([{ transform: `translateY(${start}px)` }, { transform: 'none' }], { duration: Math.max(180, 340 - Math.abs(start) * 0.3), easing: 'cubic-bezier(0.32, 0.72, 0, 1)' });
    last.current = { id: selected, from: start, glide: next };
    next.onfinish = () => { if (last.current.glide === next) ul.classList.remove('gliding'); };
  }, [selected]);
  return list;
}

export function Sidebar() {
  const conversations = useStore((s) => s.conversations);
  const selected = useStore((s) => s.selected);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const open = useStore((s) => s.sidebar);
  const field = useRef<HTMLInputElement>(null);
  const list = useGlide(selected);
  useEffect(() => { if (searching) field.current?.focus({ preventScroll: true }); }, [searching]);
  const q = query.trim().toLowerCase();
  const shown = q ? conversations.filter((c) => `${c.title} ${projectName(c.cwd)} ${c.preview}`.toLowerCase().includes(q)) : conversations;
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
      <ul ref={list}>{shown.map((c) => <Row key={c.id} c={c} selected={c.id === selected} />)}</ul>
      {q && !shown.length && <p className="empty">Nothing matches “{query}”.</p>}
      <div className="sidebar-foot">{shell.canSetTheme && <ThemeButton />}<AccentMenu /></div>
    </nav>
  );
}
