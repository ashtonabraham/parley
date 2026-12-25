import { memo, useEffect, useMemo, useState } from 'react';
import type { DiffLine, FileChange } from '../../shared/types.ts';
import { Icon } from '../bits.tsx';
import { highlight, languageOf } from '../markdown.tsx';
import { attempt, draftOf, editDraft, engine, getState, refreshChanges, toast, useStore } from '../store.ts';

/** Changes whenever the diff does, so a review only counts for what was actually reviewed. */
export function fingerprint(f: FileChange): string {
  let h = 5381;
  for (const hunk of f.hunks) for (const l of hunk.lines) for (const ch of `${l.type}${l.text}\n`) h = (Math.imul(h, 33) ^ ch.charCodeAt(0)) >>> 0;
  return `${f.status}:${f.added}:${f.removed}:${h}`;
}

function load(id: string): Record<string, string> { try { return JSON.parse(localStorage.getItem(`reviewed:${id}`) ?? '{}'); } catch { return {}; } }
function store(id: string, value: Record<string, string>): void { try { localStorage.setItem(`reviewed:${id}`, JSON.stringify(value)); } catch { /* A convenience only. */ } }

function CommentBox({ onSave, onClose }: { onSave: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState('');
  return (
    <form className="comment" onSubmit={(e) => { e.preventDefault(); if (text.trim()) onSave(text.trim()); }}>
      <textarea autoFocus rows={2} value={text} placeholder="What should change here?" aria-label="Comment" onChange={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.form!.requestSubmit(); } if (e.key === 'Escape') onClose(); }} />
      <div className="actions"><button type="submit" className="btn primary" disabled={!text.trim()}>Add to message</button><button type="button" className="btn" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const Diff = memo(function Diff({ id, file }: { id: string; file: FileChange }) {
  const [open, setOpen] = useState<string | null>(null);
  const lang = languageOf(file.path);
  const save = (line: DiffLine, text: string) => {
    const draft = draftOf(getState(), id);
    editDraft(id, { comments: [...draft.comments, { id: crypto.randomUUID(), path: file.path, line: line.newNo ?? line.oldNo ?? 0, code: line.text, text }] });
    setOpen(null);
  };
  if (file.binary) return <p className="empty">This isn’t a text file, so there’s nothing to compare line by line.</p>;
  return (
    <div className="diff">
      {file.hunks.map((h, hi) => (
        <div key={hi} className="hunk">
          {(hi > 0 || h.header) && <div className="hunk-head">{h.header || '⋯'}</div>}
          {h.lines.map((l, li) => {
            const key = `${hi}:${li}`;
            return (
              <div key={key}>
                <div className={`line ${l.type}`}>
                  <button type="button" className="num" aria-label={`Comment on line ${l.newNo ?? l.oldNo}`} onClick={() => setOpen(open === key ? null : key)}>{l.newNo ?? l.oldNo}</button>
                  <span className="sign" aria-hidden="true">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ''}</span>
                  <code dangerouslySetInnerHTML={{ __html: highlight(l.text, lang) || ' ' }} />
                </div>
                {open === key && <CommentBox onSave={(t) => save(l, t)} onClose={() => setOpen(null)} />}
              </div>
            );
          })}
        </div>
      ))}
      {file.truncated && <p className="empty">This file is too large to show in full.</p>}
      {!file.hunks.length && !file.truncated && <p className="empty">{file.status === 'renamed' ? `Renamed from ${file.oldPath}` : 'Empty file'}</p>}
    </div>
  );
});

function File({ id, file, reviewed, stale, onReview }: { id: string; file: FileChange; reviewed: boolean; stale: boolean; onReview: (yes: boolean) => void }) {
  const big = file.added + file.removed > 600;
  const [open, setOpen] = useState(!reviewed && !big);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => { setOpen(!reviewed && !big); }, [reviewed, big]);
  const slash = file.path.lastIndexOf('/') + 1;
  return (
    <section className="file-change" aria-label={file.path}>
      <header>
        <button type="button" className="file-name" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className={`turn ${open ? 'open' : ''}`}><Icon name="chevron" size={11} /></span>
          <span className="path" title={file.path}><b>{file.path.slice(slash)}</b> <small>{file.path.slice(0, slash).replace(/\/$/, '')}</small></span>
          <span className="count">{file.status === 'deleted' ? 'Deleted' : <>{file.added > 0 && <ins>+{file.added}</ins>}{file.removed > 0 && <del>−{file.removed}</del>}</>}</span>
        </button>
        <label className="review"><input type="checkbox" checked={reviewed} onChange={(e) => onReview(e.currentTarget.checked)} />Reviewed</label>
      </header>
      {stale && <p className="stale">Changed since you reviewed it</p>}
      {open && <Diff id={id} file={file} />}
      {open && (confirm
        ? <div className="discard"><span>{file.status === 'deleted' ? 'Bring this file back?' : 'Undo every change to this file? This version goes to the Trash.'}</span><button type="button" className="btn" autoFocus onClick={() => setConfirm(false)}>Keep</button>
          <button type="button" className="btn danger" onClick={() => { setConfirm(false); void attempt(engine.discard(id, file.path)).then(() => refreshChanges(id)); }}>Undo changes</button></div>
        : <div className="discard"><button type="button" className="link" onClick={() => setConfirm(true)}>Undo changes to this file</button></div>)}
    </section>
  );
}

export function ChangesPanel({ id }: { id: string }) {
  const changes = useStore((s) => s.changes[id]);
  const [reviewed, setReviewed] = useState(() => load(id));
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void refreshChanges(id); }, [id]);
  useEffect(() => { // Edits you make in your own editor count too.
    const again = () => void refreshChanges(id);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [id]);
  const prints = useMemo(() => new Map(changes?.files.map((f) => [f.path, fingerprint(f)])), [changes]);
  if (!changes) return <p className="empty">Looking for changes…</p>;
  if (!changes.repo) {
    return <div className="empty"><p>This folder isn’t tracked with Git yet, so there’s no record of what changed.</p>
      <button type="button" className="btn primary" onClick={() => void attempt(engine.startTracking(id)).then(() => refreshChanges(id))}>Start tracking changes</button></div>;
  }
  if (!changes.files.length) return <p className="empty">No changes since the last commit.</p>;

  const mark = (path: string, yes: boolean) => {
    const { [path]: _old, ...rest } = reviewed;
    const next = yes ? { ...rest, [path]: prints.get(path)! } : rest;
    setReviewed(next);
    store(id, next);
  };
  const ready = changes.files.filter((f) => reviewed[f.path] === prints.get(f.path));
  const commit = async () => {
    setBusy(true);
    try {
      await engine.commit(id, message, ready.map((f) => f.path));
      setMessage('');
      toast(`Committed ${ready.length} ${ready.length === 1 ? 'file' : 'files'}`);
    } catch (err) { toast((err as Error).message); }
    await refreshChanges(id);
    setBusy(false);
  };
  return (
    <div className="changes">
      <div className="files">
        {changes.files.map((f) => <File key={f.path} id={id} file={f} reviewed={reviewed[f.path] === prints.get(f.path)} stale={f.path in reviewed && reviewed[f.path] !== prints.get(f.path)} onReview={(yes) => mark(f.path, yes)} />)}
        {changes.more > 0 && <p className="empty">And {changes.more} more files.</p>}
      </div>
      <form className="commit" onSubmit={(e) => { e.preventDefault(); void commit(); }}>
        <input value={message} placeholder={ready.length ? 'Commit message' : 'Mark files as reviewed to commit them'} aria-label="Commit message" disabled={!ready.length} onChange={(e) => setMessage(e.currentTarget.value)} />
        <button type="submit" className="btn primary" disabled={busy || !ready.length || !message.trim()}>Commit {ready.length > 0 && (ready.length === 1 ? '1 file' : `${ready.length} files`)}</button>
      </form>
    </div>
  );
}
