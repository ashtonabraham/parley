import { useEffect, useState } from 'react';
import { Icon, projectName, RenameField } from './bits.tsx';
import { attach, Composer } from './Composer.tsx';
import { Inspector, NAMES } from './Inspector.tsx';
import { NewButton, Sidebar } from './Sidebar.tsx';
import { present } from './slide.ts';
import { setTheme } from './theme.ts';
import { attempt, engine, getState, listed, newConversation, PANELS, panelsOf, select, shell, start, toggleAll, togglePanel, toggleSidebar, useStore, type Panel } from './store.ts';
import { Thread } from './Thread.tsx';

function run(command: string): boolean {
  const { selected, sidebar } = getState();
  // These two live in the sidebar, so bring it back first.
  if (!sidebar && (command === 'new' || command === 'find')) { toggleSidebar(); requestAnimationFrame(() => run(command)); return true; }
  const step = (by: number) => { const conversations = listed(getState()); const i = conversations.findIndex((c) => c.id === selected); const next = conversations[i + by]; if (next) void select(next.id); };
  if (command.startsWith('open:')) void select(command.slice(5));
  else if (command === 'new') document.querySelector<HTMLButtonElement>('.sidebar-top .icon-btn')?.click();
  else if (command === 'find') document.querySelector<HTMLButtonElement>('.search button')?.click();
  else if (command === 'attach') { const picker = document.querySelector<HTMLInputElement>('.composer input[type=file]'); if (!picker) return false; picker.click(); }
  else if (command === 'dictate') { const mic = document.querySelector<HTMLButtonElement>('.voice-done') ?? document.querySelector<HTMLButtonElement>('.mic'); if (!mic) return false; mic.click(); }
  else if (command === 'sidebar') toggleSidebar();
  else if (command === 'match') void attempt(setTheme('system'));
  else if (command === 'stop') { if (selected) void attempt(engine.stop(selected)); }
  else if (command === 'previous') step(-1);
  else if (command === 'next') step(1);
  else if (command === 'allow') { const b = [...document.querySelectorAll<HTMLButtonElement>('[data-allow]')].at(-1); if (!b) return false; b.click(); }
  else if (command === 'all') { if (selected) toggleAll(); }
  else if (PANELS.includes(command as Panel)) { if (selected) togglePanel(command as Panel); }
  else return false;
  return true;
}
const KEYS: Record<string, string> = { n: 'new', k: 'find', u: 'attach', b: 'sidebar', '.': 'stop', '{': 'previous', '}': 'next', '[': 'previous', ']': 'next', '1': 'changes', '2': 'terminal', '3': 'preview', '0': 'all', Enter: 'allow' };

function Title({ id, title }: { id: string; title: string }) {
  const [editing, setEditing] = useState(false);
  if (editing) return <RenameField title={title} onDone={(next) => { setEditing(false); if (next) void attempt(engine.rename(id, next)); }} />;
  return <h1 title="Double-click to rename" onDoubleClick={() => setEditing(true)}>{title}</h1>;
}

function Install() {
  const [copied, setCopied] = useState(false);
  const line = 'curl -fsSL https://claude.ai/install.sh | bash';
  return (
    <div className="welcome">
      <h1>Parley needs Claude Code</h1>
      <p>Parley is a window onto Claude Code, which does the actual work on your computer. Paste this into Terminal to install it, then reopen Parley. It also works with ChatGPT, if you have its Mac app or the codex command.</p>
      <div className="install"><code>{line}</code><button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(line).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy'}</button></div>
      <button type="button" className="link" onClick={() => void shell.openExternal('https://code.claude.com/docs')}>Other ways to install</button>
    </div>
  );
}

export function App() {
  const ready = useStore((s) => s.ready);
  const health = useStore((s) => s.health);
  const selected = useStore((s) => s.selected);
  const conversation = useStore((s) => s.conversations.find((c) => c.id === s.selected));
  const panels = useStore(panelsOf);
  const sidebar = useStore((s) => s.sidebar);
  const who = [health?.claude && 'Claude', health?.chatgpt && 'ChatGPT'].filter(Boolean).join(' or ');
  const leaving = useStore((s) => s.leaving);
  const changes = useStore((s) => (s.selected ? s.changes[s.selected] : undefined));
  const server = useStore((s) => (s.selected ? s.servers[s.selected] : undefined));
  const toast = useStore((s) => s.toast);
  const [dropping, setDropping] = useState(false);

  useEffect(() => {
    void start();
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && !(e.ctrlKey && (e.target as HTMLElement).closest('.xterm')) && KEYS[e.key] && run(KEYS[e.key]!)) e.preventDefault(); };
    const onCommand = (e: Event) => { run((e as CustomEvent<string>).detail); };
    const onFocus = () => { const id = getState().selected; if (id) void engine.markRead(id).catch(() => {}); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('parley-command', onCommand);
    window.addEventListener('focus', onFocus);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('parley-command', onCommand); window.removeEventListener('focus', onFocus); };
  }, []);

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDropping(false);
    // A folder starts a conversation there; anything else is attached.
    const folder = [...e.dataTransfer.items].find((i) => i.webkitGetAsEntry?.()?.isDirectory)?.getAsFile();
    const path = folder && shell.pathForFile(folder);
    if (path) return newConversation(path);
    if (selected) await attach(selected, [...e.dataTransfer.files]);
  };

  if (!ready) return null;
  const files = changes?.files.length ?? 0;
  const tuck = `${sidebar ? 'Hide' : 'Show'} sidebar`;

  return (
    <div className={`app ${panels.length ? 'with-panel' : ''} ${sidebar ? '' : 'no-sidebar'}`}
      onDragOver={(e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) setDropping(true); }}
      onDragLeave={(e) => { if (!e.relatedTarget) setDropping(false); }} onDrop={(e) => void onDrop(e)}>
      <Sidebar />
      <div className="tuck"><button type="button" className="icon-btn" aria-label={tuck} title={`${tuck} (⌘B)`} onClick={toggleSidebar}><Icon name="tuck" size={18} /></button></div>
      <i className="paper" />
      <main>
        <header className="top drag">
          {conversation && (
            <>
              <div className="who"><Title key={conversation.id} id={conversation.id} title={conversation.title} /><p title={conversation.cwd}>{projectName(conversation.cwd)}{changes?.branch ? ` on ${changes.branch}` : ''}</p></div>
              <div className="panels" key={conversation.id} role="group" aria-label="Panels">
                {PANELS.map((p, i) => (
                  <button key={p} type="button" aria-pressed={panels.includes(p)} aria-label={p === 'changes' && files ? `Changes, ${files} ${files === 1 ? 'file' : 'files'}` : NAMES[p]} title={`${NAMES[p]} (⌘${i + 1})`} onClick={() => togglePanel(p)}>
                    <Icon name={p} /><span>{NAMES[p]}</span>
                    {p === 'changes' && files > 0 && <b>{files}</b>}
                    {p === 'preview' && server && <i className="live" title={server} />}
                  </button>
                ))}
                <button type="button" aria-pressed={panels.length === PANELS.length} aria-label="Show all" title="Show all (⌘0)" onClick={toggleAll}><Icon name="all" /></button>
              </div>
            </>
          )}
        </header>
        {conversation ? <><Thread conversation={conversation} /><Composer conversation={conversation} /></>
          : !health ? null
          : !health.claude && !health.chatgpt ? <Install />
          : (
            <div className="welcome">
              <h1>Message {who === 'Claude' ? 'Claude Code' : who} like you’d message a friend</h1>
              <p>Pick a project folder to start. {who === 'Claude or ChatGPT' ? 'It' : who} reads the code, makes changes and runs things there, and checks with you along the way.</p>
              <NewButton className="btn primary large" label="Choose a folder">Choose a folder</NewButton>
              <p className="aside">Or drop a folder anywhere in this window.</p>
            </div>
          )}
      </main>
      {present(panels, leaving).length > 0 && conversation && <Inspector id={conversation.id} panels={panels} leaving={leaving} />}
      {dropping && <div className="dropzone">Drop to attach, or drop a folder to start there</div>}
      {toast && <div className="toast" role="alert">{toast}</div>}
    </div>
  );
}
