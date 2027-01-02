import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import type { Effort, Maker, Trust } from '../shared/types.ts';
import { globeColor, PARALLELS, SPIN } from './globe.ts';

const PATHS = {
  newProject: 'M9.4 6H8.6L6.9 4H3.7A1.7 1.7 0 0 0 2 5.7v9.1a1.7 1.7 0 0 0 1.7 1.7h11a1.7 1.7 0 0 0 1.7-1.7v-3M14.5 9.9a4.4 4.4 0 1 0 0-8.8 4.4 4.4 0 0 0 0 8.8ZM14.5 3.5v4M12.5 5.5h4',
  more: 'M10 5h.01M10 10h.01M10 15h.01',
  all: 'M3 5a1.5 1.5 0 0 1 1.5-1.5h11A1.5 1.5 0 0 1 17 5v10a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15ZM10 3.5v13M3 10h7',
  split: 'M3 5a1.5 1.5 0 0 1 1.5-1.5h11A1.5 1.5 0 0 1 17 5v10a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15ZM10 3.5v13',
  search: 'M9 15A6 6 0 1 0 9 3a6 6 0 0 0 0 12ZM13.5 13.5 17 17',
  plus: 'M10 4v12M4 10h12',
  up: 'M10 16V4.5M5 9.5l5-5 5 5',
  stop: 'M6.5 6.5h7v7h-7Z',
  chevron: 'M7.5 5l5 5-5 5',
  down: 'M6 8l4 4 4-4',
  close: 'M5.5 5.5l9 9M14.5 5.5l-9 9',
  check: 'M4.5 10.5l3.5 3.5 7.5-8',
  changes: 'M10 3.5v7M6.5 7h7M6.5 15.5h7',
  terminal: 'M4 5.5l4.5 4.5L4 14.5M10.5 15H16',
  preview: 'M3 5.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 7.5h14',
  reload: 'M15.5 10a5.5 5.5 0 1 1-1.7-4M14.5 3v3.5H11',
  camera: 'M3 7a1.5 1.5 0 0 1 1.5-1.5H6.5L8 3.5h4l1.5 2h2A1.5 1.5 0 0 1 17 7v7.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5ZM10 13.2a2.7 2.7 0 1 0 0-5.4 2.7 2.7 0 0 0 0 5.4Z',
  phone: 'M7 2.5h6a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 16V4A1.5 1.5 0 0 1 7 2.5ZM9 15h2',
  file: 'M5 3.5A1.5 1.5 0 0 1 6.5 2H11l4 4v10.5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 5 16.5ZM11 2v4h4',
  folder: 'M3 6a1.5 1.5 0 0 1 1.5-1.5H8l1.5 2h6A1.5 1.5 0 0 1 17 8v6.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z',
  external: 'M8 4.5H5.5a1.5 1.5 0 0 0-1.5 1.5v8.5A1.5 1.5 0 0 0 5.5 16H14a1.5 1.5 0 0 0 1.5-1.5V12M11.5 4H16v4.5M16 4l-7 7',
  ask: 'M7 7.3a3 3 0 1 1 4.6 2.5c-1 .7-1.6 1.3-1.6 2.6M10 16h.01',
  edits: 'M3.8 16.2l.9-3.8 8.5-8.5a2 2 0 0 1 2.9 2.9l-8.5 8.5Z',
  plan: 'M2.8 5.8l1.7 1.7 3-3.3M11 6h6.2M2.8 13.8l1.7 1.7 3-3.3M11 14h6.2',
  anything: 'M11.4 2.6L4.6 11.4h4.6l-.8 6 6.9-8.9h-4.7Z',
  tuck: 'M12.5 5l-5 5 5 5',
  clip: 'M16.3 9.3l-6.4 6.4a3.9 3.9 0 0 1-5.5-5.5l6.6-6.6a2.6 2.6 0 0 1 3.7 3.7l-6.5 6.5a1.3 1.3 0 0 1-1.9-1.9l5.9-5.8',
  mention: 'M13 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM13 7v3.8a1.9 1.9 0 0 0 3.8 0V10a6.8 6.8 0 1 0-2.7 5.4',
  slash: 'M3 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM12 7l-4 6',
} as const;

export function Icon({ name, size = 16 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={name === 'more' ? 2.4 : 1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} fill={name === 'stop' ? 'currentColor' : 'none'} />
    </svg>
  );
}

export const TRUST: Record<Trust, { name: string; about: string }> = {
  ask: { name: 'Ask first', about: 'Checks with you before changing files or running commands' },
  edits: { name: 'Edit freely', about: 'Changes files without asking. Still checks before most commands' },
  plan: { name: 'Plan only', about: 'Reads and plans. Changes nothing until you approve' },
  anything: { name: 'Allow everything', about: 'Runs any command and changes any file on this computer without asking. Mistakes can’t always be undone' },
};

/** ChatGPT works in a sandbox, so what it does without asking isn't quite the same. */
const SANDBOXED: Partial<Record<Trust, string>> = {
  ask: 'Looks at any file by itself. Checks with you before changing files or running a command that could',
  edits: 'Changes files and runs commands in this project without asking. Checks before going outside it, or online',
  plan: 'Looks at any file and plans. Can’t change anything',
};
export const trustAbout = (trust: Trust, maker: Maker): string => (maker === 'chatgpt' && SANDBOXED[trust]) || TRUST[trust].about;

export const Badge = ({ trust }: { trust: Trust }) => <i className="badge"><Icon name={trust} size={12} /></i>;

export const EFFORT: Record<Effort, { name: string; about: string }> = {
  default: { name: 'Default', about: 'The model’s usual amount' },
  low: { name: 'Low', about: 'Quickest. Good for small, clear changes' },
  medium: { name: 'Medium', about: 'Balanced' },
  high: { name: 'High', about: 'Thinks longer. Good for tricky bugs' },
  xhigh: { name: 'Extra high', about: 'For large or subtle work' },
  max: { name: 'Max', about: 'Slowest and most thorough. Uses the most of your limit' },
};

export interface MenuOption { value: string; label: string; about?: string; lead?: ReactNode; keys?: string; danger?: boolean; /** If there's more than one, you see one group at a time. */ group?: string }

/**
 * A menu is quick to use while it's still growing, but then an item can move out from under the pointer
 * between pressing and letting go, and the click is lost. So a press made then stays with its item, unless
 * you move away.
 */
const keepPress = {
  onPointerDown(e: PointerEvent<HTMLElement>) {
    const item = (e.target as Element).closest('button');
    if (e.button || !item || !e.currentTarget.getAnimations().length) return;
    const { clientX: x, clientY: y, pointerId } = e;
    item.setPointerCapture(pointerId);
    item.onpointermove = (to) => { if (Math.hypot(to.clientX - x, to.clientY - y) > 8 && item.hasPointerCapture(pointerId)) item.releasePointerCapture(pointerId); };
    item.onlostpointercapture = () => { item.onpointermove = item.onlostpointercapture = null; };
  },
};

export function Menu({ label, options, value, onPick, children, foot, className = '', align = 'start', up = false }: {
  label: string; options: MenuOption[]; value?: string; onPick: (value: string) => void; children: ReactNode;
  /** Goes at the end, and stays in view when the rest scrolls. It may depend on the group. */
  foot?: ReactNode | ((group?: string) => ReactNode); className?: string; align?: 'start' | 'end'; up?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  /** Opened with the mouse, so nothing shows which item the arrow keys are on. The first press shows it, and the next ones move. */
  const quiet = useRef(false);
  const groups = [...new Set(options.map((o) => o.group))];
  const [looking, setLooking] = useState<string>();
  const group = looking ?? options.find((o) => o.value === value)?.group ?? groups[0];
  const below = typeof foot === 'function' ? foot(group) : foot;

  useEffect(() => {
    if (!open) return setLooking(undefined);
    const items = () => [...root.current!.querySelectorAll<HTMLElement>('[role^=menuitem]')];
    (items().find((i) => i.getAttribute('aria-checked') === 'true') ?? items()[0])?.focus();
    quiet.current = !document.activeElement!.matches(':focus-visible');
    const away = (e: globalThis.MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('mousedown', away);
    return () => window.removeEventListener('mousedown', away);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (!open) return;
    const items = [...root.current!.querySelectorAll<HTMLElement>('[role^=menuitem]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    else if (groups.length > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      quiet.current = false;
      flushSync(() => setLooking(groups[(groups.indexOf(group) + (e.key === 'ArrowRight' ? 1 : groups.length - 1)) % groups.length]));
      root.current!.querySelector<HTMLElement>('[role^=menuitem]')?.focus();
    }
    else if (quiet.current && e.key.startsWith('Arrow')) quiet.current = false;
    else if (e.key === 'ArrowDown') items[(at + 1) % items.length]?.focus();
    else if (e.key === 'ArrowUp') items.at(at > 0 ? at - 1 : -1)?.focus();
    else if (e.key === 'Tab') { setOpen(false); return; }
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div className="menu-root" ref={root} onKeyDown={onKeyDown}>
      <button type="button" ref={trigger} className={className} aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)}>{children}</button>
      {open && (
        <div className={`menu ${align} ${up ? 'up' : ''}`} role="menu" aria-label={label} {...keepPress}>
          {options.filter((o) => o.group === group).map((o) => (
            <button key={o.value} type="button" role={value === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={value === undefined ? undefined : o.value === value}
              className={o.danger ? 'danger' : ''} onClick={() => { setOpen(false); onPick(o.value); }}>
              {o.lead}
              <span><b>{o.label}</b>{o.about && <small>{o.about}</small>}</span>
              {o.keys && <kbd aria-hidden="true">{o.keys}</kbd>}
              {o.value === value && <Icon name="check" />}
            </button>
          ))}
          {(below || groups.length > 1) && (
            <div className="foot">
              {below}
              {groups.length > 1 && <div className="groups">{groups.map((g) => <button key={g} type="button" aria-pressed={g === group} onClick={() => setLooking(g)}>{g}</button>)}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Something in a menu to turn on or off. The menu stays open, so you can see that it did. */
export function Switch({ label, about, on, onTurn }: { label: string; about: string; on: boolean; onTurn: (on: boolean) => void }) {
  return <button type="button" role="menuitemcheckbox" aria-checked={on} className="switch" onClick={() => onTurn(!on)}><span><b>{label}</b><small>{about}</small></span><i /></button>;
}

/** Edit a name in place: Return or clicking away saves, Escape cancels. */
export function RenameField({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
  const cancelled = useRef(false);
  return (
    <input className="rename" autoFocus defaultValue={title} aria-label="Name" onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.stopPropagation()}
      onBlur={(e) => { const next = e.currentTarget.value.trim(); onDone(cancelled.current || !next || next === title ? null : next); }}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') cancelled.current = true; if (e.key === 'Escape' || e.key === 'Enter') e.currentTarget.blur(); }} />
  );
}

/** A menu at the pointer: right-click, two-finger click, or a ⋯ button. */
export function ContextMenu({ at, label, options, onPick, onClose, children }: { at: { x: number; y: number }; label: string; options: MenuOption[]; onPick: (value: string) => void; onClose: () => void; children?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const quiet = useRef(false);
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const { offsetWidth: width, offsetHeight: height } = box.current!; // Its full size, though it has only begun to grow.
    setPos({ x: Math.min(at.x, window.innerWidth - width - 8), y: Math.min(at.y, window.innerHeight - height - 8) });
    box.current!.querySelector('button')?.focus();
    quiet.current = !document.activeElement!.matches(':focus-visible');
  }, [at]);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) onClose(); };
    window.addEventListener('mousedown', away);
    window.addEventListener('blur', onClose);
    window.addEventListener('wheel', away, { passive: true });
    return () => { window.removeEventListener('mousedown', away); window.removeEventListener('blur', onClose); window.removeEventListener('wheel', away); if (box.current?.contains(document.activeElement)) before?.focus(); };
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    const items = [...box.current!.querySelectorAll('button')];
    const now = items.find((i) => i === document.activeElement) ?? items[0]!;
    const middle = (i: HTMLElement) => i.offsetLeft + i.offsetWidth / 2;
    /** To the next line, or around to the far end. Some lines hold several items, so go to the nearest. */
    const line = (way: 1 | -1) => {
      const ahead = items.filter((i) => (i.offsetTop - now.offsetTop) * way > 0);
      const top = Math.min(...(ahead.length ? ahead : items).map((i) => i.offsetTop * way)) * way;
      items.filter((i) => i.offsetTop === top).reduce((best, i) => (Math.abs(middle(i) - middle(now)) < Math.abs(middle(best) - middle(now)) ? i : best)).focus();
    };
    const along = (way: 1 | -1) => { const next = items[items.indexOf(now) + way]; if (next?.parentElement === now.parentElement && now.parentElement !== box.current) next!.focus(); };
    if (e.key === 'Escape' || e.key === 'Tab') onClose();
    else if (quiet.current && e.key.startsWith('Arrow')) quiet.current = false;
    else if (e.key === 'ArrowDown') line(1);
    else if (e.key === 'ArrowUp') line(-1);
    else if (e.key === 'ArrowRight') along(1);
    else if (e.key === 'ArrowLeft') along(-1);
    else return;
    e.preventDefault();
  };
  return createPortal(
    <div ref={box} className="menu context" role="menu" aria-label={label} style={{ left: pos.x, top: pos.y, transformOrigin: `${at.x - pos.x}px ${at.y - pos.y}px` }} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()} {...keepPress}>
      {options.map((o) => <button key={o.value} type="button" role="menuitem" className={o.danger ? 'danger' : ''} onClick={() => { onClose(); onPick(o.value); }}><span><b>{o.label}</b></span></button>)}
      {children}
    </div>, document.body);
}

export const projectName = (cwd: string): string => cwd.split('/').filter(Boolean).at(-1) ?? cwd;

export const stillness = window.matchMedia('(prefers-reduced-motion: reduce)');

const turning = (spin: string[]) => spin.map((d) => ({ d: `path("${d}")` }));

/**
 * A conversation's globe. While Claude works it turns, and a soft flash passes across it.
 * Choosing the conversation gives it one quick spin that slows to a stop, with no flash, so the two don't look alike.
 */
export function Globe({ color, working, selected }: { color: number; working: boolean; selected: boolean }) {
  const { light, dark } = globeColor(color);
  const globe = useRef<SVGSVGElement>(null);
  const old = useRef(color);
  useLayoutEffect(() => {
    const shade = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    // The one you're in is the color of its words, whatever its own.
    if (old.current !== color && !selected && !stillness.matches) globe.current!.animate({ stroke: [globeColor(old.current)[shade], globeColor(color)[shade]] }, { duration: 260, easing: 'ease-out' });
    old.current = color;
  }, [color]);
  const lines = useRef<SVGPathElement>(null);
  useEffect(() => {
    if (!working || stillness.matches) return;
    const turn = lines.current!.animate(turning(SPIN), { duration: 1400, iterations: Infinity });
    // Finish the turn it's on, so it comes to rest instead of jumping back.
    return () => turn.effect!.updateTiming({ iterations: Number(turn.effect!.getComputedTiming().currentIteration) + 1 });
  }, [working]);
  const was = useRef(selected);
  useEffect(() => {
    const chosen = selected && !was.current;
    was.current = selected;
    if (!chosen || stillness.matches || lines.current!.getAnimations().length) return; // One that's already turning carries on.
    lines.current!.animate(turning([...SPIN, ...SPIN.slice(1), ...SPIN.slice(1)]), { duration: 700, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' });
  }, [selected]);
  return (
    <svg ref={globe} className={`globe ${working ? 'working' : ''}`} width={36} height={36} viewBox="0 0 40 40" style={{ ['--light' as string]: light, ['--dark' as string]: dark }} aria-hidden="true">
      <path d={PARALLELS} /><path ref={lines} d={SPIN[0]} />
      <circle cx={20} cy={20} r={17.6} />
    </svg>
  );
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const clock = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function dayName(d: Date): string {
  const now = new Date();
  if (sameDay(d, now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return 'Yesterday';
  if (now.getTime() - d.getTime() < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}
export function listTime(at: number): string { const d = new Date(at); return sameDay(d, new Date()) ? clock(d) : dayName(d); }
export function threadTime(at: number): { day: string; time: string } { const d = new Date(at); return { day: dayName(d), time: clock(d) }; }
