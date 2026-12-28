import { useEffect, useMemo, useRef, useState } from 'react';
import type { Conversation, Theme } from '../shared/types.ts';
import { Avatar, ContextMenu, Icon, listTime, Menu, projectName, RenameField, type MenuOption } from './bits.tsx';
import { attempt, engine, newConversation, select, shell, useStore } from './store.ts';

export function NewButton({ children, className, label = 'New conversation' }: { children: React.ReactNode; className: string; label?: string }) {
  const conversations = useStore((s) => s.conversations);
  const recent = useMemo<MenuOption[]>(() => [...new Set(conversations.map((c) => c.cwd))].slice(0, 6)
    .map((cwd) => ({ value: cwd, label: projectName(cwd), about: cwd, lead: <Avatar cwd={cwd} size={26} /> })), [conversations]);
  if (!recent.length) return <button type="button" className={className} aria-label={label} title={label} onClick={() => void newConversation()}>{children}</button>;
  return (
    <Menu label={label} className={className} options={[...recent, { value: '', label: 'Choose another folder…', lead: <span className="menu-icon"><Icon name="folder" /></span> }]}
      onPick={(cwd) => void newConversation(cwd || undefined)}>{children}</Menu>
  );
}

function Row({ c, selected }: { c: Conversation; selected: boolean }) {
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const save = (title: string | null) => { setEditing(false); if (title) void attempt(engine.rename(c.id, title)); };

  if (removing) {
    return (
      <li className="row-confirm">
        <p>Delete this conversation? Your project files stay as they are.</p>
        <div><button type="button" className="btn" autoFocus onClick={() => setRemoving(false)}>Keep</button>
          <button type="button" className="btn danger" onClick={() => void attempt(engine.remove(c.id))}>Delete</button></div>
      </li>
    );
  }
  return (
    <li className={`row trust-${c.trust} ${selected ? 'selected' : ''} ${menu ? 'menu-open' : ''}`} onContextMenu={(e) => { if (editing) return; e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }); }}>
      <button type="button" className="row-main" aria-current={selected ? 'true' : undefined} onClick={() => void select(c.id)} onDoubleClick={() => setEditing(true)}>
        <span className={`dot ${c.status === 'needs-you' ? 'needs' : c.unread && !selected ? 'unread' : ''}`} />
        <Avatar cwd={c.cwd} />
        <span className="row-text">
          <span className="row-top">
            {editing ? <RenameField title={c.title} onDone={save} />
              : <b>{c.title}</b>}
            <time>{listTime(c.updatedAt)}</time>
          </span>
          <span className="row-project">{projectName(c.cwd)}</span>
          <span className="row-preview">
            {c.status === 'needs-you' ? <em>Needs your answer</em> : c.status === 'working' ? <><Dots /> Working</> : c.preview || 'No messages yet'}
          </span>
        </span>
      </button>
      {!editing && <button type="button" className="row-more" aria-label={`Options for ${c.title}`} aria-haspopup="menu" aria-expanded={!!menu}
        onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4 }); }}><Icon name="more" size={16} /></button>}
      {menu && <ContextMenu at={menu} label={`Options for ${c.title}`} options={[{ value: 'rename', label: 'Rename' }, { value: 'delete', label: 'Delete…', danger: true }]}
        onPick={(v) => (v === 'rename' ? setEditing(true) : setRemoving(true))} onClose={() => setMenu(null)} />}
    </li>
  );
}

export const Dots = () => <span className="dots" aria-hidden="true"><i /><i /><i /></span>;

const THEME_OPTIONS: (MenuOption & { value: Theme })[] = [{ value: 'system', label: 'Match this Mac' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }];

function ThemeMenu() {
  const [theme, setTheme] = useState<Theme | null>(null);
  useEffect(() => { void shell.theme().then(setTheme); }, []);
  if (!theme) return null;
  return (
    <div className="sidebar-foot">
      <Menu label="Light or dark" className="icon-btn" up value={theme} options={THEME_OPTIONS} onPick={(v) => { setTheme(v as Theme); void attempt(shell.setTheme(v as Theme)); }}><Icon name="theme" /></Menu>
    </div>
  );
}

export function Sidebar() {
  const conversations = useStore((s) => s.conversations);
  const selected = useStore((s) => s.selected);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { if (searching) field.current?.focus({ preventScroll: true }); }, [searching]);
  const q = query.trim().toLowerCase();
  const shown = q ? conversations.filter((c) => `${c.title} ${projectName(c.cwd)} ${c.preview}`.toLowerCase().includes(q)) : conversations;
  return (
    <nav className="sidebar" aria-label="Conversations">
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
      <ul>{shown.map((c) => <Row key={c.id} c={c} selected={c.id === selected} />)}</ul>
      {q && !shown.length && <p className="empty">Nothing matches “{query}”.</p>}
      <ThemeMenu />
    </nav>
  );
}
