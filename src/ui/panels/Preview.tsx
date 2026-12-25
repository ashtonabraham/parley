import { useEffect, useRef, useState } from 'react';
import { Icon } from '../bits.tsx';
import { isLocal } from '../markdown.tsx';
import { attempt, draftOf, editDraft, getState, setState, shell, toast, useStore } from '../store.ts';

/** Accept "5173", "localhost:5173/about" or a full address. Only this computer's own servers. */
export function toLocalUrl(text: string): string | null {
  const t = text.trim();
  const url = /^\d{2,5}(\/|$)/.test(t) ? `http://localhost:${t}` : /^https?:\/\//i.test(t) ? t : `http://${t}`;
  return isLocal(url) ? url : null;
}

export function PreviewPanel({ id }: { id: string }) {
  const url = useStore((s) => s.servers[id]);
  const [address, setAddress] = useState(url ?? '');
  const [phone, setPhone] = useState(false);
  const [round, setRound] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => { setAddress(url ?? ''); }, [url]);

  const go = () => {
    const next = toLocalUrl(address);
    if (!next) return toast('The preview only opens pages on this computer, like localhost:3000.');
    setState({ servers: { ...getState().servers, [id]: next } });
    setRound(round + 1);
  };
  const photograph = async () => {
    const r = frame.current!.getBoundingClientRect();
    const data = await attempt(shell.capture({ x: r.x, y: r.y, width: r.width, height: r.height }));
    if (!data) return;
    const draft = draftOf(getState(), id);
    editDraft(id, { uploads: [...draft.uploads, { name: `Preview ${new URL(url!).pathname.replace(/\//g, ' ').trim() || 'home'}.png`, mime: 'image/png', data, thumb: `data:image/png;base64,${data}` }] });
    document.getElementById('composer')?.focus();
  };

  return (
    <div className="preview">
      <form className="preview-bar" onSubmit={(e) => { e.preventDefault(); go(); }}>
        <button type="button" className="icon-btn" aria-label="Reload" title="Reload" disabled={!url} onClick={() => setRound(round + 1)}><Icon name="reload" /></button>
        <input value={address} placeholder="localhost:3000" aria-label="Address" spellCheck={false} onChange={(e) => setAddress(e.currentTarget.value)} />
        <button type="button" className="icon-btn" aria-label="Phone size" title="Phone size" aria-pressed={phone} disabled={!url} onClick={() => setPhone(!phone)}><Icon name="phone" /></button>
        <button type="button" className="icon-btn" aria-label="Open in browser" title="Open in browser" disabled={!url} onClick={() => void shell.openExternal(url!)}><Icon name="external" /></button>
        {shell.canCapture && <button type="button" className="icon-btn" aria-label="Attach a screenshot" title="Attach a screenshot to your message" disabled={!url} onClick={() => void photograph()}><Icon name="camera" /></button>}
      </form>
      {url
        ? <div className={`stage ${phone ? 'phone' : ''}`}><iframe key={`${url}#${round}`} ref={frame} src={url} title="Preview" sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups" /></div>
        : <p className="empty">When a dev server starts, in the terminal or by Claude, it shows up here. You can also type an address.</p>}
    </div>
  );
}
