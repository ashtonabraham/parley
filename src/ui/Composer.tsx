import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { CHATGPT, FOLDER, makerOf, MAKERS, type Conversation, type Effort, type SlashCommand, type Trust } from '../shared/types.ts';
import { Arm, Robot } from './Antics.tsx';
import { Badge, EFFORT, Icon, Menu, projectName, Switch, TRUST, trustAbout, type MenuOption } from './bits.tsx';
import { toUpload } from './files.ts';
import { handOver, MicIcon } from './MicIcon.tsx';
import { attempt, draftOf, editDraft, engine, expectMessage, getState, mull, sendDraft, setEarly, shell, useStore } from './store.ts';
import { TrustIcon } from './TrustIcon.tsx';
import { weave } from './voice.ts';
import { Voice } from './Voice.tsx';

interface Hint { value: string; about?: string }

/** The /command or @file being typed at the cursor, if any. */
export function tokenAt(text: string, caret: number): { kind: '/' | '@'; query: string; from: number } | null {
  const before = text.slice(0, caret);
  const slash = /^\/([\w:-]*)$/.exec(before);
  if (slash) return { kind: '/', query: slash[1]!, from: 0 };
  const at = /(?:^|\s)@([^\s@]*)$/.exec(before);
  return at ? { kind: '@', query: at[1]!, from: caret - at[1]!.length - 1 } : null;
}

const NO_COMMANDS: SlashCommand[] = [];

export async function attach(id: string, files: Iterable<File>): Promise<void> {
  const uploads = (await Promise.all([...files].map((f) => attempt(toUpload(f))))).filter((u) => u !== undefined);
  editDraft(id, { uploads: [...draftOf(getState(), id).uploads, ...uploads] });
}

export function Composer({ conversation: c }: { conversation: Conversation }) {
  const draft = useStore((s) => draftOf(s, c.id));
  const models = useStore((s) => s.models);
  const maker = makerOf(c.model);
  const commands = useStore((s) => (maker === 'claude' ? s.commands : NO_COMMANDS)); // They're Claude Code's.
  const tracked = useStore((s) => s.changes[c.id]?.repo);
  const early = useStore((s) => s.early);
  const started = useStore((s) => s.started === c.id);
  const [hints, setHints] = useState<Hint[]>([]);
  const [at, setAt] = useState(0);
  const [caret, setCaret] = useState(0);
  const [asked, setAsked] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [talking, setTalking] = useState<{ id: string; at: number } | null>(null);
  const mic = useRef<HTMLButtonElement>(null);
  const back = useRef<ReturnType<typeof handOver> | null>(null);
  const shown = useRef(c.id);
  shown.current = c.id;
  const token = tokenAt(draft.text, caret);
  const ready = draft.text.trim() || draft.uploads.length || draft.comments.length;

  useEffect(() => { input.current?.focus(); }, [c.id]);
  useEffect(() => { mull(c.id); }, [draft, c.id, c.status, c.trust, c.model, c.effort, early]);
  useEffect(() => () => mull(null), []);
  useLayoutEffect(() => { if (!talking && mic.current) back.current?.(mic.current); back.current = null; }, [talking]);
  useLayoutEffect(() => {
    const el = input.current!;
    el.style.height = '0';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft.text]);

  useEffect(() => {
    setAt(0);
    if (!token) { setHints([]); return; }
    if (token.kind === '/') {
      setHints(commands.filter((x) => x.name.toLowerCase().includes(token.query.toLowerCase()))
        .sort((a, b) => Number(b.name.startsWith(token.query)) - Number(a.name.startsWith(token.query))).map((x) => ({ value: x.name, about: x.description })));
      return;
    }
    let stale = false;
    void engine.findFiles(c.id, token.query).then((files) => { if (!stale) setHints(files.map((value) => ({ value }))); }, () => {});
    return () => { stale = true; };
  }, [token?.kind, token?.query, c.id, commands, asked]);
  useEffect(() => { document.getElementById(`hint-${at}`)?.scrollIntoView({ block: 'nearest' }); }, [at]);

  /** Replace part of the message, and leave the cursor after what was put in. */
  const type = (from: number, to: number, text: string) => {
    editDraft(c.id, { text: draft.text.slice(0, from) + text + draft.text.slice(to) });
    const pos = from + text.length;
    setCaret(pos);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(pos, pos); });
  };
  const accept = (hint: Hint) => {
    if (!token) return;
    type(token.from, caret, `${token.kind}${hint.value} `);
  };

  /** Types "@" or "/" for you, which brings up its list. */
  const suggest = (kind: '@' | '/') => {
    setAsked(asked + 1); // It may be there already, with its list put away.
    if (token?.kind === kind) return type(caret, caret, '');
    // A command only counts at the very start of a message, in place of any other.
    if (kind === '/') return type(0, /^(\/[\w:-]*)?/.exec(draft.text)![0].length, '/');
    const from = Math.min(caret, draft.text.length);
    type(from, from, /\S$/.test(draft.text.slice(0, from)) ? ' @' : '@');
  };

  const addFolder = async () => {
    const path = await attempt(shell.pickFolder('add'));
    const { uploads } = draftOf(getState(), c.id);
    if (path && !uploads.some((u) => u.path === path)) editDraft(c.id, { uploads: [...uploads, { name: projectName(path), mime: FOLDER, path }] });
    input.current?.focus();
  };

  const icon = (name: 'clip' | 'folder' | 'mention' | 'slash') => <span className="menu-icon"><Icon name={name} size={18} /></span>;
  const extras: (MenuOption & { pick: () => void })[] = [
    { value: 'files', label: 'Add files or photos', keys: '⌘U', lead: icon('clip'), pick: () => picker.current?.click() },
    { value: 'folder', label: 'Add folder', lead: icon('folder'), pick: () => void addFolder() },
    // The list of files comes from Git, so without it there is nothing to offer.
    ...(tracked === false ? [] : [{ value: 'mention', label: 'Mention a project file', keys: '@', lead: icon('mention'), pick: () => suggest('@') }]),
    ...(commands.length ? [{ value: 'commands', label: 'Slash commands', keys: '/', lead: icon('slash'), pick: () => suggest('/') }] : []),
  ];

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return; // Mid-way through typing a Japanese or Chinese word, say.
    if (hints.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt((at + (e.key === 'ArrowDown' ? 1 : hints.length - 1)) % hints.length); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.metaKey && hints[at]!.value !== token?.query)) { e.preventDefault(); accept(hints[at]!); return; }
      if (e.key === 'Escape') { e.preventDefault(); setHints([]); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); void sendDraft(c.id); }
  };

  /** What you said goes where the cursor was, in the message you were saying it for, even if you're looking at another by now. */
  const said = (id: string, at: number) => (words: string) => {
    const { text } = draftOf(getState(), id);
    const next = weave(text, Math.min(at, text.length), words);
    editDraft(id, { text: next.text });
    if (id !== shown.current) return;
    setCaret(next.caret);
    requestAnimationFrame(() => input.current?.setSelectionRange(next.caret, next.caret));
  };
  const quiet = (id: string) => () => {
    const done = mic.current?.parentElement?.querySelector('.voice-done');
    if (done && id === shown.current) back.current = handOver(done);
    setTalking((t) => (t?.id === id ? null : t));
    if (id === shown.current) requestAnimationFrame(() => input.current?.focus());
  };

  const modelName = c.model === 'default' ? 'Default model' : models.find((m) => m.value === c.model)?.name ?? c.model.replace(CHATGPT, '');

  const efforts = models.find((m) => m.value === c.model)?.efforts ?? [];
  const mixed = models.some((m) => makerOf(m.value) !== makerOf(models[0]!.value));

  return (
    <div className="composer" onPointerEnter={() => expectMessage(c.id)}>
      {hints.length > 0 && (
        <ul className="hints" role="listbox" id="hints" aria-label="Suggestions">
          {hints.map((h, i) => <li key={h.value} id={`hint-${i}`} role="option" aria-selected={i === at} onMouseDown={(e) => { e.preventDefault(); accept(h); }} onMouseMove={() => setAt(i)}><b>{token?.kind === '/' ? `/${h.value}` : h.value}</b>{h.about && <small>{h.about}</small>}</li>)}
        </ul>
      )}
      {(draft.uploads.length > 0 || draft.comments.length > 0) && (
        <ul className="tray">
          {draft.uploads.map((u, i) => (
            <li key={`${u.name}-${i}`}>{u.thumb ? <img src={u.thumb} alt="" /> : <Icon name={u.mime === FOLDER ? 'folder' : 'file'} />}<span title={u.path}>{u.name}</span>
              <button type="button" aria-label={`Remove ${u.name}`} onClick={() => editDraft(c.id, { uploads: draft.uploads.filter((_, n) => n !== i) })}><Icon name="close" size={12} /></button></li>
          ))}
          {draft.comments.map((m) => (
            <li key={m.id} title={m.text}><span><b>{m.path.split('/').at(-1)}:{m.line}</b> {m.text}</span>
              <button type="button" aria-label="Remove comment" onClick={() => editDraft(c.id, { comments: draft.comments.filter((x) => x.id !== m.id) })}><Icon name="close" size={12} /></button></li>
          ))}
        </ul>
      )}
      <div className="composer-row">
        <Menu label="Add files and more" className="round" up options={extras} onPick={(v) => extras.find((o) => o.value === v)!.pick()}><Icon name="plus" size={18} /></Menu>
        <input ref={picker} type="file" multiple hidden onChange={(e) => { void attach(c.id, [...(e.currentTarget.files ?? [])]); e.currentTarget.value = ''; }} />
        <div className="field" data-voice={talking?.id === c.id || undefined}>
          <textarea id="composer" ref={input} rows={1} value={draft.text} placeholder={`Message ${MAKERS[maker].name}`} aria-label="Message" aria-controls={hints.length ? 'hints' : undefined} aria-activedescendant={hints.length ? `hint-${at}` : undefined}
            onChange={(e) => { setCaret(e.currentTarget.selectionStart); editDraft(c.id, { text: e.currentTarget.value }); expectMessage(c.id); }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)} onKeyDown={onKeyDown} onBlur={() => setHints([])}
            onPaste={(e) => { const files = [...e.clipboardData.files]; if (files.length) { e.preventDefault(); void attach(c.id, files); } }} />
          {shell.canDictate && <button type="button" ref={mic} className="mic" aria-label="Dictate" title="Dictate (⌘D)" onClick={() => { setTalking({ id: c.id, at: input.current!.selectionEnd }); expectMessage(c.id); }}><MicIcon shape="mic" /></button>}
          {c.status !== 'idle' && !ready
            ? <button type="button" className="send stop" aria-label="Stop" title="Stop (⌘.)" onClick={() => void attempt(engine.stop(c.id))}><Icon name="stop" size={18} /></button>
            : <button type="button" className="send" aria-label="Send" title={started ? 'Send. Claude has already started.' : 'Send'} data-started={started || undefined} disabled={!ready} onPointerEnter={() => mull(c.id, true)} onClick={() => void sendDraft(c.id)}><Icon name="up" size={17} /></button>}
          {talking?.id === c.id && <Voice key={c.id} onText={said(c.id, talking.at)} onClose={quiet(c.id)} />}
        </div>
      </div>
      <div className="composer-foot">
        <Menu label={`How much ${MAKERS[maker].name} can do without asking`} className="chip" up value={c.trust} onPick={(v) => void attempt(engine.setTrust(c.id, v as Trust))}
          options={(Object.keys(TRUST) as Trust[]).map((t) => ({ value: t, label: TRUST[t].name, about: trustAbout(t, maker), lead: <Badge trust={t} /> }))}>
          <TrustIcon key={c.id} trust={c.trust} />{TRUST[c.trust].name}<Icon name="down" size={12} />
        </Menu>
        <span className="gap" />
        {efforts.length > 0 && (
          <Menu label="Effort" className="chip" up align="end" value={c.effort} onPick={(v) => void attempt(engine.setEffort(c.id, v as Effort))}
            options={(['default', ...efforts] as Effort[]).map((e) => ({ value: e, label: EFFORT[e]?.name ?? e, about: EFFORT[e]?.about }))}>
            <Arm />{EFFORT[c.effort]?.name ?? c.effort} effort<Icon name="down" size={12} />
          </Menu>
        )}
        {models.length > 0 && (
          <Menu label="Model" className="chip" up align="end" value={c.model} onPick={(v) => void attempt(engine.setModel(c.id, v))} options={models.map((m) => ({ value: m.value, label: m.name, about: m.description, group: mixed ? MAKERS[makerOf(m.value)].name : undefined }))}
            foot={(group) => (!mixed || group === MAKERS.claude.name) && models.some((m) => makerOf(m.value) === 'claude') && <Switch label="Start before you send" about="When you pause, Claude starts on your message, so its reply comes sooner. It only reads files until you press Send. Wrong guesses use some of your plan." on={early} onTurn={setEarly} />}>
            <Robot />{modelName}<Icon name="down" size={12} />
          </Menu>
        )}
      </div>
    </div>
  );
}
