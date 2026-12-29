import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';

const COLORS: readonly (readonly [string, string])[] = [
  ['Black', '#000000'], ['Dark gray', '#404040'], ['Gray', '#7f7f7f'], ['Brown', '#7b3f00'],
  ['Dark red', '#c00000'], ['Red', '#e3191b'], ['Orange', '#c55a11'], ['Gold', '#9a6b00'],
  ['Green', '#2e7d32'], ['Teal', '#00757f'], ['Blue', '#1f5fbf'], ['Dark blue', '#1f3864'],
  ['Purple', '#6a3fa0'], ['Magenta', '#b0217c'],
];
/** Rust reports this resolved color for text without a color of its own. */
const AUTOMATIC = '#24211d';

/** Chooses `auto` or a `#rrggbb` text color; Rust applies it to its own selection. */
export function TextColorPicker({ color, onChoose, disabled = false }: {
  readonly color: string | null | undefined;
  readonly onChoose: (color: string) => void;
  readonly disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState({ x: 12, y: 64 });
  const dialog = useRef<HTMLDialogElement>(null);
  const custom = useRef<HTMLInputElement>(null);
  const choose = useRef(onChoose);
  useLayoutEffect(() => { choose.current = onChoose; });
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, [open]);
  useEffect(() => {
    // React's onChange follows every movement inside the system color picker;
    // the native event fires once, so one choice is one undo step.
    const input = custom.current;
    if (!open || !input) return;
    const chosen = () => {
      dialog.current?.close();
      setOpen(false);
      choose.current(input.value);
    };
    input.addEventListener('change', chosen);
    return () => input.removeEventListener('change', chosen);
  }, [open]);

  function show(event: MouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    setAnchor({ x: Math.max(8, Math.min(rect.left, window.innerWidth - 268)),
      y: Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 260)) });
    setOpen(true);
  }
  function pick(value: string) {
    // Close first: closing returns focus to this button, and the edit then
    // moves it to the document, where typing and Undo belong.
    dialog.current?.close();
    setOpen(false);
    onChoose(value);
  }

  return <>
    <button type="button" className="format-button format-color" disabled={disabled} aria-label="Text color"
      title="Text color" aria-haspopup="dialog" aria-expanded={open}
      onMouseDown={(event) => event.preventDefault()} onClick={show}>
      <span aria-hidden="true">A</span>
      <span aria-hidden="true" className="format-color-bar" style={{ background: color ?? 'transparent' }} />
    </button>
    {open && <dialog ref={dialog} className="writer-color-choice" aria-label="Text color"
      style={{ '--picker-x': `${anchor.x}px`, '--picker-y': `${anchor.y}px` } as CSSProperties}
      onCancel={(event) => { event.preventDefault(); setOpen(false); }}
      onClick={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
      <button type="button" className="writer-color-automatic" aria-pressed={color === AUTOMATIC}
        onClick={() => pick('auto')}>Automatic</button>
      <div className="writer-color-grid" role="group" aria-label="Colors">
        {COLORS.map(([name, value]) => <button key={value} type="button" aria-label={name} title={name}
          aria-pressed={color === value} style={{ background: value }} onClick={() => pick(value)} />)}
      </div>
      <label className="writer-color-custom">More colors
        <input ref={custom} type="color" defaultValue={color ?? '#000000'} /></label>
      <button type="button" className="writer-color-close" onClick={() => setOpen(false)}>Cancel</button>
    </dialog>}
  </>;
}
