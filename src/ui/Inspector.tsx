import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { Icon } from './bits.tsx';
import { ChangesPanel } from './panels/Changes.tsx';
import { PreviewPanel } from './panels/Preview.tsx';
import { TerminalPanel, TerminalTabs } from './panels/Terminal.tsx';
import { present } from './slide.ts';
import { closePanel, type Panel, type State } from './store.ts';

export const NAMES: Record<Panel, string> = { changes: 'Changes', terminal: 'Terminal', preview: 'Preview' };
const VIEWS: Record<Panel, (props: { id: string }) => React.ReactNode> = { changes: ChangesPanel, terminal: TerminalPanel, preview: PreviewPanel };

const MIN_WIDTH = 320;
/** From here up, the preview gets a tall column of its own. */
const TWO_COLUMNS = 800;
const MIN_HEIGHT = 120;

function useWindowWidth(): number {
  const [width, setWidth] = useState(window.innerWidth);
  useEffect(() => {
    const update = () => setWidth(window.innerWidth);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return width;
}

/** Follow a drag from start to finish, wherever the pointer goes. */
function dragging(e: PointerEvent, move: (dx: number, dy: number) => void): void {
  e.preventDefault();
  const el = e.currentTarget;
  const { clientX, clientY } = e;
  el.setPointerCapture(e.pointerId); // Also keeps the preview's page from swallowing the drag.
  const onMove = (ev: Event) => move((ev as globalThis.PointerEvent).clientX - clientX, (ev as globalThis.PointerEvent).clientY - clientY);
  const stop = () => { el.removeEventListener('pointermove', onMove); el.removeEventListener('lostpointercapture', stop); };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('lostpointercapture', stop);
}

/** The sizes you've dragged them to. They're kept here because the panels come and go as you move between conversations. */
const sizes: { chosen: number | null; share: Record<Panel, number> } = {
  chosen: null,
  share: { changes: 5, terminal: 4, preview: 6 }, // Whole numbers, because a panel on its own with a share below 1 wouldn't fill the height.
};

/**
 * The right-hand side: any mix of changes, terminal and preview. The panels are
 * always siblings and only their grid placement changes, so rearranging never
 * restarts a terminal or reloads the page you're previewing.
 */
export function Inspector({ id, panels, leaving }: { id: string; panels: Panel[]; leaving: State['leaving'] }) {
  const windowWidth = useWindowWidth();
  const [chosen, setChosen] = useState(sizes.chosen);
  const [share, setShare] = useState(sizes.share);
  useEffect(() => { Object.assign(sizes, { chosen, share }); }, [chosen, share]);
  const box = useRef<HTMLElement>(null);

  const roomy = windowWidth - 292 - 460;
  const most = Math.max(MIN_WIDTH, windowWidth - (windowWidth > 1000 ? 640 : 380));
  const width = Math.min(most, chosen ?? (panels.length === 3 && roomy >= TWO_COLUMNS ? Math.min(roomy, 1100) : 520));
  const split = width >= TWO_COLUMNS && panels.length > 1 && panels.includes('preview');
  const column = split ? panels.filter((p) => p !== 'preview') : panels;
  const resizeWidth = (w: number) => setChosen(Math.min(Math.max(MIN_WIDTH, w), most));

  /** Trade height between a panel and the one above it. */
  const trade = (panel: Panel, by: number, from: Record<string, number>) => {
    const above = column[column.indexOf(panel) - 1]!;
    const total = from[panel]! + from[above]!;
    const next = Math.min(Math.max(MIN_HEIGHT, from[above]! + by), total - MIN_HEIGHT);
    setShare((s) => ({ ...s, ...from, [above]: next, [panel]: total - next }));
  };
  const heights = () => Object.fromEntries(column.map((p) => [p, box.current!.querySelector<HTMLElement>(`[data-panel=${p}]`)!.offsetHeight]));

  const style: CSSProperties = {
    ...(panels.length ? { width } : { width: 0, borderLeft: 0 }), // The last one is on its way out, over the chat.
    gridTemplateColumns: split ? 'minmax(0, 1fr) minmax(0, 1fr)' : 'minmax(0, 1fr)',
    gridTemplateRows: column.map((p) => `minmax(${MIN_HEIGHT}px, ${share[p]}fr)`).join(' '),
  };
  return (
    <aside className="inspector" ref={box} style={style} aria-label="Panels">
      <div className="resize" role="separator" aria-orientation="vertical" aria-label="Resize panels" tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'ArrowLeft') resizeWidth(width + 24); if (e.key === 'ArrowRight') resizeWidth(width - 24); }}
        onPointerDown={(e) => dragging(e, (dx) => resizeWidth(width - dx))} />
      {present(panels, leaving).map((p) => {
        const View = VIEWS[p];
        const out = leaving[p];
        const beside = split && p === 'preview';
        const stacked = !out && !beside && column.indexOf(p) > 0;
        return (
          <section key={p} data-panel={p} className={`panel ${stacked ? 'stacked' : ''} ${beside ? 'beside' : ''} ${out ? 'leaving' : ''}`} aria-label={NAMES[p]} inert={!!out}
            style={out ?? (beside ? { gridColumn: 2, gridRow: `1 / span ${column.length}` } : { gridColumn: 1, gridRow: column.indexOf(p) + 1 })}>
            {stacked && <div className="resize-row" role="separator" aria-orientation="horizontal" aria-label={`Resize ${NAMES[p]}`} tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'ArrowUp') trade(p, -24, heights()); if (e.key === 'ArrowDown') trade(p, 24, heights()); }}
              onPointerDown={(e) => { const from = heights(); dragging(e, (_dx, dy) => trade(p, dy, from)); }} />}
            <div className={`panel-top ${stacked ? '' : 'drag'}`}>{p === 'terminal' ? <TerminalTabs id={id} /> : <h2>{NAMES[p]}</h2>}<button type="button" className="icon-btn" aria-label={`Close ${NAMES[p]}`} title={`Close ${NAMES[p]}`} onClick={() => closePanel(p)}><Icon name="close" /></button></div>
            <View key={id} id={id} />
          </section>
        );
      })}
    </aside>
  );
}
