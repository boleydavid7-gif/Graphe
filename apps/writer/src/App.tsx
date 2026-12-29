import {
  browseProairetosFiles, canSaveInPlace, canSaveToProairetos, failProairetosExport, maximumBytes,
  reportFilesState, requestProairetosSaveDialog, SaveCanceled, saveToProairetos, sendProairetosExport, takeFilesOpen,
  type FilesExportRequest,
} from './proairetosFilesBridge';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { EngineClient, EngineError } from './engine';
import type { EditorSurfaceHandle } from './EditorSurface';
import { PagedEditor, type PageInfo } from './PagedEditor';
import { PagePreview, type LayoutOrigin, type PreviewZoom } from './PagePreview';
import { WriterIcon } from './WriterIcon';
import { TextColorPicker } from './TextColorPicker';
import { VisualPicker, type PreviewChoice } from './VisualPicker';
import { FindBar } from './FindBar';
import { StorageError, WriterStorage, type StoredDocument } from './storage';
import { WriterSaveController, type SaveAssociation, type SaveState } from './autosave';
import type { Alignment, CompatibilityReport, DocumentFormat, ExportAssessment, ImageView, LayoutAction, WriterCommand, WriterView } from './types';
import './styles.css';
import fontLicensesUrl from '../../../crates/office-layout/fonts/NOTICE.txt?url';
import formatLicensesUrl from '../../../crates/office-formats/THIRD_PARTY_NOTICES.txt?url';
import fontLoadingLicensesUrl from '../../../crates/office-layout/THIRD_PARTY_NOTICES.txt?url';
import imageLicensesUrl from '../../../crates/office-core/THIRD_PARTY_NOTICES.txt?url';
import grapheLicenseUrl from '../../../LICENSE?url';
import softwareNoticesUrl from '../THIRD_PARTY_NOTICES.txt?url';

function safeHyperlink(value: string): boolean {
  // Explicit ASCII control rejection matches the Rust URL validation contract.
  if (value.length === 0 || value.length > 2048 ||
    // eslint-disable-next-line no-control-regex
    /[\s\x00-\x1f\x7f<>"\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username && !url.password && !!url.hostname;
  } catch { return false; }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'That didn’t work. Try again.';
}

function Dialog({ title, children, onClose, busy = false, className }: {
  title: string; children: ReactNode; onClose: () => void; busy?: boolean; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const label = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    const visual = window.visualViewport;
    const position = () => {
      dialog?.style.setProperty('--save-copy-top', `${visual?.offsetTop ?? 0}px`);
      dialog?.style.setProperty('--save-copy-height', `${visual?.height ?? window.innerHeight}px`);
    };
    if (className?.split(' ').includes('save-copy-dialog')) {
      position();
      window.addEventListener('resize', position);
      visual?.addEventListener('resize', position);
      visual?.addEventListener('scroll', position);
    }
    dialog?.showModal();
    return () => {
      window.removeEventListener('resize', position);
      visual?.removeEventListener('resize', position);
      visual?.removeEventListener('scroll', position);
      dialog?.close();
    };
  }, [className]);
  return <dialog ref={ref} className={className} aria-labelledby={label} onCancel={(event) => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <div className="dialog-heading"><h2 id={label}>{title}</h2>
      <button aria-label="Close dialog" className="icon-button" disabled={busy} onClick={onClose}>×</button>
    </div>
    {children}
  </dialog>;
}

function AlignmentIcon({ alignment }: { alignment: Alignment }) {
  const lengths = alignment === 'justify' ? [18, 18, 18, 18] : [18, 12, 18, 9];
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24">
    {lengths.map((length, index) => <path key={index}
      d={`M${alignment === 'right' ? 21 - length : alignment === 'center' ? (24 - length) / 2 : 3} ${5 + index * 5}h${length}`}
      stroke="currentColor" strokeWidth="1.6" />)}
  </svg>;
}

type LibraryEntry = Pick<StoredDocument, 'id' | 'title' | 'etag' | 'updatedAt'>;
type PreservedImport = { file: File; format: DocumentFormat; message: string; report: CompatibilityReport | undefined };
type HyperlinkDialogState = {
  label: string;
  initialLabel: string;
  url: string;
  existing: boolean;
  selection: WriterView['selection'];
  origin: Pick<WriterView, 'sessionId' | 'documentId' | 'revision'>;
};
const PARAGRAPH_METRICS = [
  { key: 'spacingBeforePt', label: 'Before', unit: 'pt', min: 0, max: 144, step: 0.5 },
  { key: 'spacingAfterPt', label: 'After', unit: 'pt', min: 0, max: 144, step: 0.5 },
  { key: 'indentLeftIn', label: 'Left', unit: 'in', min: 0, max: 4, step: 0.05 },
  { key: 'indentRightIn', label: 'Right', unit: 'in', min: 0, max: 4, step: 0.05 },
  { key: 'firstLineIn', label: 'First line', unit: 'in', min: -2, max: 4, step: 0.05 },
] as const;
type ParagraphMetricKey = (typeof PARAGRAPH_METRICS)[number]['key'] | 'lineSpacingMultiple';
type ParagraphMetricFields = Record<ParagraphMetricKey, string>;
type ParagraphDialogState = {
  values: ParagraphMetricFields;
  original: ParagraphMetricFields;
  selection: WriterView['selection'];
  origin: Pick<WriterView, 'sessionId' | 'documentId' | 'revision'>;
  error: string;
};


type PaperKind = 'letter' | 'a4' | 'legal' | 'custom';
type PageOrientation = 'portrait' | 'landscape';
type PageSetupFields = {
  paper: PaperKind; orientation: PageOrientation;
  widthIn: string; heightIn: string;
  topIn: string; rightIn: string; bottomIn: string; leftIn: string;
};
type PageSetupDialogState = {
  section: NonNullable<WriterView['pageSetup']>;
  origin: Pick<WriterView, 'sessionId' | 'documentId' | 'revision'>;
  values: PageSetupFields;
  original: PageSetupFields;
  error: string;
};
const PAPERS = [
  { key: 'letter', label: 'US Letter', width: 12240, height: 15840 },
  { key: 'a4', label: 'A4', width: 11906, height: 16838 },
  { key: 'legal', label: 'US Legal', width: 12240, height: 20160 },
] as const;
function inches(twips: number): string { return String(Number((twips / 1440).toFixed(3))); }
function paperFor(width: number, height: number): PaperKind {
  const short = Math.min(width, height), long = Math.max(width, height);
  return PAPERS.find((paper) => Math.abs(paper.width - short) <= 2
    && Math.abs(paper.height - long) <= 2)?.key ?? 'custom';
}
function pageFields(page: NonNullable<WriterView['pageSetup']>): PageSetupFields {
  const { width, height, orientation } = page.pageSize;
  const margins = page.pageMargins;
  return {
    paper: paperFor(width, height),
    orientation: orientation ?? (width > height ? 'landscape' : 'portrait'),
    widthIn: inches(width), heightIn: inches(height),
    topIn: inches(margins.top), rightIn: inches(margins.right),
    bottomIn: inches(margins.bottom), leftIn: inches(margins.left),
  };
}

type RemoveSectionDialogState = {
  sectionId: string;
  sectionNumber: number;
  origin: Pick<WriterView, 'sessionId' | 'documentId' | 'revision'>;
  error: string;
};

interface ImageDialogState {
  readonly image: ImageView;
  readonly origin: Pick<WriterView, 'sessionId' | 'documentId' | 'revision'>;
  readonly width: string;
  readonly height: string;
  readonly lock: boolean;
  readonly altText: string;
  readonly alignment: ImageView['alignment'];
}

const EMPTY_IMAGE_URLS: ReadonlyMap<string, string> = new Map();

function numericParagraphValue(value: number | null): string {
  return value === null ? '' : String(Number(value.toFixed(3)));
}

// The displayed compatibility names are saved as requested, while rendering
// uses the pinned open-source substitute. No proprietary font is bundled.
// Names below in FONT_GROUPS are actual pinned font files.
const COMMON_FONT_SUBSTITUTIONS = [
  { name: 'Times New Roman', substitute: 'Tinos' },
  { name: 'Arial', substitute: 'Arimo' },
  { name: 'Calibri', substitute: 'Carlito' },
  { name: 'Cambria', substitute: 'Caladea' },
] as const;
const COMMON_FONT_NAMES = new Set<string>(COMMON_FONT_SUBSTITUTIONS.map(({ name }) => name));
function commonFontSubstitute(font: string | null | undefined): string | null {
  return COMMON_FONT_SUBSTITUTIONS.find(({ name }) => name.toLowerCase() === font?.toLowerCase())?.substitute ?? null;
}

// Unknown names from imported documents remain selectable and are preserved.
const FONT_GROUPS = [
  { label: 'Sans serif', names: ['Arimo', 'Carlito', 'Source Sans 3', 'Inter', 'Montserrat', 'DM Sans', 'Work Sans'] },
  { label: 'Serif', names: ['Tinos', 'Caladea', 'EB Garamond', 'Libre Baskerville', 'Lora'] },
  { label: 'Display', names: ['Playfair Display', 'Space Grotesk', 'Oswald'] },
  { label: 'Monospace', names: ['JetBrains Mono', 'Roboto Mono'] },
  { label: 'Languages and symbols', names: [
    'Noto Sans Arabic', 'Noto Sans Devanagari', 'Noto Sans Hebrew', 'Noto Emoji',
  ] },
] as const;
const BUNDLED_FONTS = new Set<string>(FONT_GROUPS.flatMap((group) => [...group.names]));
function bundledFontPreview(font: string | null | undefined): string {
  const substitute = commonFontSubstitute(font);
  if (substitute) return substitute;
  switch (font?.toLowerCase()) {
    case 'helvetica': return 'Arimo';
    case 'times': case 'serif': return 'Tinos';
    case 'source sans pro': return 'Source Sans 3';
    default: return font && BUNDLED_FONTS.has(font) ? font : 'Arimo';
  }
}
function fontPreviewDescription(font: string | null | undefined): string {
  const substitute = commonFontSubstitute(font);
  if (substitute) return `Uses ${substitute} — substitute, not the original font`;
  if (font && !BUNDLED_FONTS.has(font)) return 'Closest bundled preview';
  return font ?? 'Mixed fonts';
}
function bundledFontSample(font: string | null | undefined): string {
  switch (font) {
    case 'Noto Sans Arabic': return 'مرحباً بالعالم';
    case 'Noto Sans Devanagari': return 'नमस्ते दुनिया';
    case 'Noto Sans Hebrew': return 'שלום עולם';
    case 'Noto Emoji': return '☀ ♥ ☺';
    default: return 'Aa Bb Cc 123';
  }
}
function fontVisualLabel(font: string): string {
  const original = COMMON_FONT_SUBSTITUTIONS.find(({ substitute }) => substitute === font)?.name;
  return original ? font + ' (' + original + ')' : font;
}
function stylePreviewSize(name: string): number {
  if (/^heading[\s_-]*1$/i.test(name)) return 18;
  if (/^heading[\s_-]*2$/i.test(name)) return 15;
  if (/^heading[\s_-]*3$/i.test(name)) return 13;
  if (/^title$/i.test(name)) return 20;
  return 13;
}
function fontOptions(current: string | null | undefined) {
  return <>
    <option value="" disabled>{current === null ? 'Mixed fonts' : 'Select font'}</option>
    <optgroup label="Common fonts (licensed substitutes)">
      {COMMON_FONT_SUBSTITUTIONS.map(({ name, substitute }) => <option key={name} value={name}
        style={{ fontFamily: `"${substitute}", sans-serif` }}>{name} (uses {substitute})</option>)}
    </optgroup>
    {FONT_GROUPS.map((group) => <optgroup key={group.label} label={group.label}>
      {group.names.map((name) => <option key={name} value={name}
        style={{ fontFamily: `"${bundledFontPreview(name)}", sans-serif` }}>{name}</option>)}
    </optgroup>)}
    {current && !BUNDLED_FONTS.has(current) && !COMMON_FONT_NAMES.has(current) &&
      <optgroup label="From document (using a substitute)">
        <option value={current}>{current}</option>
      </optgroup>}
  </>;
}

type SaveAsState = {
  format: DocumentFormat;
  filename: string;
  assessment: ExportAssessment | null;
  error: string;
};

const DOCX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const FILE_FORMATS: readonly { format: DocumentFormat; label: string; mediaType: string }[] = [
  { format: 'writer', label: 'Graphe document (.writer)', mediaType: 'application/octet-stream' },
  { format: 'docx', label: 'Word document (.docx)', mediaType: DOCX_MEDIA_TYPE },
  { format: 'odt', label: 'OpenDocument text (.odt)', mediaType: 'application/vnd.oasis.opendocument.text' },
  { format: 'rtf', label: 'Rich Text Format (.rtf)', mediaType: 'application/rtf' },
  { format: 'txt', label: 'Plain text (.txt)', mediaType: 'text/plain;charset=utf-8' },
  { format: 'pdf', label: 'PDF document (.pdf) — export only', mediaType: 'application/pdf' },
];

function fileFormat(file: File): DocumentFormat {
  const extension = file.name.split('.').at(-1)?.toLowerCase();
  const byExtension = FILE_FORMATS.find((item) => item.format === extension);
  if (byExtension) return byExtension.format;
  const mediaType = file.type.toLowerCase().split(';')[0];
  // Generic binary MIME is deliberately not used to guess Writer on import.
  const byMediaType = FILE_FORMATS.find((item) => item.format !== 'writer' && item.mediaType.split(';')[0] === mediaType);
  if (byMediaType) return byMediaType.format;
  if (mediaType === 'text/rtf') return 'rtf';
  throw new Error('Choose a .writer, .docx, .odt, .rtf or .txt file. TXT supports UTF-8 or BOM-marked UTF-16. PDF is available for export only.');
}

interface FilesLink {
  readonly sessionId: string;
  readonly fileId: string;
  readonly name: string;
  readonly format: DocumentFormat;
  readonly place: string;
  /** The Rust revision that file holds. */
  readonly revision: string;
  /** Format warnings already confirmed for this file. */
  readonly accepted: string;
}

function exportForFiles(client: EngineClient, format: DocumentFormat): { bytes: Uint8Array; warnings: string } {
  const assessment = client.assessExport(format);
  return { bytes: client.exportFormat(format, assessment.warnings.length > 0, assessment),
    warnings: assessment.warnings.map((warning) => warning.message).join('\n') };
}

function formatName(format: string): string {
  return format === 'writer' ? 'Graphe' : format.toUpperCase();
}

function formatMediaType(format: string): string {
  return FILE_FORMATS.find((item) => item.format === format)?.mediaType ?? 'application/octet-stream';
}

function requestDownload(url: string, filename: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.target = '_blank';
  link.rel = 'noopener';
  link.hidden = true;
  // Keep the activation target connected and inside the active modal, rather
  // than inert behind it. A browser that previews a file must not replace Writer.
  (document.activeElement?.closest('dialog[open]') ?? document.body).append(link);
  try { link.click(); }
  finally { link.remove(); }
}

function safeFilename(title: string, extension: string): string {
  const base = (title.trim() || 'Untitled document').replace(/\.(writer\.json|writer|docx|odt|rtf|txt|pdf)$/i, '');
  const name = [...(base || 'Untitled document')]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || (code >= 0x7f && code <= 0x9f) || '\\/:*?"<>|'.includes(character) ? '_' : character;
    }).slice(0, 100).join('');
  return `${name}.${extension}`;
}

export default function App() {
  const engine = useRef<EngineClient | null>(null);
  const storage = useRef<WriterStorage | null>(null);
  const surface = useRef<EditorSurfaceHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const imageReadOrigin = useRef<{ client: EngineClient; view: WriterView } | null>(null);
  const compositionActive = useRef(false);
  const documentMenu = useRef<HTMLDetailsElement>(null);
  const findPanel = useRef<HTMLDivElement>(null);
  const pendingFindFocus = useRef(false);
  const replacementFocus = useRef<{ previous: Element | null } | null>(null);
  const saveAsReturnFocus = useRef<{
    target: HTMLElement | null; editor: boolean; sessionId: string; documentId: string;
  } | null>(null);
  const pendingSaveAsFocus = useRef<{
    previous: Element | null;
    requested: NonNullable<typeof saveAsReturnFocus.current>;
  } | null>(null);
  const viewRef = useRef<WriterView | null>(null);
  const dirtyRef = useRef(false);
  const documentOpenRef = useRef(true);
  const saveController = useRef<WriterSaveController | null>(null);
  const pending = useRef<(() => void | Promise<void>) | null>(null);
  const preparedExportUrl = useRef<string | null>(null);
  const [preparedExport, setPreparedExport] = useState<{ url: string; filename: string; automaticFailed: boolean } | null>(null);
  const [view, setView] = useState<WriterView | null>(null);
  const [startupError, setStartupError] = useState('');
  const [startupAttempt, setStartupAttempt] = useState(0);
  const [fontProgress, setFontProgress] = useState<import('./font-loader').FontLoadProgress | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dirty, setDirtyState] = useState(false);
  const [documentOpen, setDocumentOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [savedLocally, setSavedLocally] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>({
    phase: 'idle', dirty: false, savedLocally: false, composing: false, error: null,
  });
  const [composing, setComposing] = useState(false);
  const [library, setLibrary] = useState<readonly LibraryEntry[] | null>(null);
  const [libraryProblems, setLibraryProblems] = useState<readonly { message: string; id?: string }[]>([]);
  const [unsavedDialog, setUnsavedDialog] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [exportDisclosure, setExportDisclosure] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [saveAs, setSaveAs] = useState<SaveAsState | null>(null);
  const [preservedImport, setPreservedImport] = useState<PreservedImport | null>(null);
  const [pagePreview, setPagePreview] = useState(false);
  const [previewZoom, setPreviewZoom] = useState<PreviewZoom>('fit');
  const [moreFormatting, setMoreFormatting] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [hyperlinkDialog, setHyperlinkDialog] = useState<HyperlinkDialogState | null>(null);
  const [paragraphDialog, setParagraphDialog] = useState<ParagraphDialogState | null>(null);
  const [pageSetupDialog, setPageSetupDialog] = useState<PageSetupDialogState | null>(null);
  const [removeSectionDialog, setRemoveSectionDialog] = useState<RemoveSectionDialogState | null>(null);
  const [tableDialog, setTableDialog] = useState<{ rows: number; columns: number; revision: string } | null>(null);
  const [imageDialog, setImageDialog] = useState<ImageDialogState | null>(null);
  const [imagePresentation, setImagePresentation] = useState<{
    sessionId: string; urls: ReadonlyMap<string, string>;
  }>({ sessionId: '', urls: EMPTY_IMAGE_URLS });
  const pendingTableFocus = useRef(false);
  const [filesLink, setFilesLink] = useState<FilesLink | null>(null);
  const filesLinkRef = useRef<FilesLink | null>(null);
  const exportedCopy = useRef<{ sessionId: string; revision: string; format: DocumentFormat; warnings: string } | null>(null);
  const [activeTab, setActiveTab] = useState<'write' | 'insert' | 'layout' | 'review'>('write');
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const ribbonRef = useRef<HTMLDivElement | null>(null);
  const previousTabRef = useRef(activeTab);
  useLayoutEffect(() => {
    const client = engine.current;
    if (!view || !client) return;
    try {
      const urls = client.presentationImages(view);
      setImagePresentation((previous) => previous.sessionId === view.sessionId
        && previous.urls.size === urls.size && [...urls].every(([id, url]) => previous.urls.get(id) === url)
        ? previous : { sessionId: view.sessionId, urls });
    } catch (failure) { setError(message(failure)); }
  }, [view]);
  useLayoutEffect(() => {
    if (!tableDialog && pendingTableFocus.current) {
      pendingTableFocus.current = false;
      surface.current?.focus();
    }
  }, [tableDialog]);
  useEffect(() => {
    if (previousTabRef.current === activeTab) return;
    previousTabRef.current = activeTab;
    const ribbon = ribbonRef.current;
    if (!ribbon || typeof ribbon.animate !== 'function' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const animation = ribbon.animate(
      [{ opacity: .68, transform: 'translateY(3px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 230, easing: 'cubic-bezier(.22, 1, .36, 1)' }
    );
    return () => animation.cancel();
  }, [activeTab]);

  const [pageInfo, setPageInfo] = useState<PageInfo>({ pageCount: null, currentPage: null, status: 'loading', zoomPercent: null });
  const editingPageInfo = useRef(pageInfo);
  const previousPreview = useRef(false);

  useEffect(() => () => {
    if (preparedExportUrl.current) URL.revokeObjectURL(preparedExportUrl.current);
  }, []);

  function dismissPreparedExport() {
    if (preparedExportUrl.current) URL.revokeObjectURL(preparedExportUrl.current);
    preparedExportUrl.current = null;
    setPreparedExport(null);
  }

  function download(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const previous = preparedExportUrl.current;
    preparedExportUrl.current = url;
    let automaticFailed = false;
    try { requestDownload(url, filename); }
    catch { automaticFailed = true; }
    setPreparedExport({ url, filename, automaticFailed });
    if (previous) URL.revokeObjectURL(previous);
    // Keep this one immutable copy usable through a fresh, native link gesture.
    // There is no browser API confirming that a download reached Files/disk.
  }

  useLayoutEffect(() => {
    const enteringPreview = !previousPreview.current && pagePreview;
    const returningToEditing = previousPreview.current && !pagePreview;
    previousPreview.current = pagePreview;
    if (!documentOpen || !documentOpenRef.current) return;
    if (enteringPreview) {
      setPageInfo({ pageCount: null, currentPage: null, status: 'loading', zoomPercent: null });
      // This is a fixed interface root, independent of native document IDs.
      document.getElementById('writer-page-preview')?.focus({ preventScroll: true });
    } else if (returningToEditing) {
      setPageInfo(editingPageInfo.current);
      // Restore the Rust selection in the same commit that reveals the editor.
      // Deferring focus would let the first keyboard event target a removed
      // preview control, or steal focus from a control reached afterward.
      surface.current?.focus();
    }
  }, [documentOpen, pagePreview]);

  useLayoutEffect(() => {
    if (!pendingFindFocus.current || !findOpen || pagePreview) return;
    pendingFindFocus.current = false;
    findPanel.current?.querySelector('input')?.focus({ preventScroll: true });
  }, [findOpen, pagePreview]);

  useLayoutEffect(() => {
    const requested = replacementFocus.current;
    if (!requested || !documentOpen || !documentOpenRef.current) return;
    replacementFocus.current = null;
    if (document.activeElement !== requested.previous && document.activeElement !== document.body) return;
    if (pagePreview) document.getElementById('writer-page-preview')?.focus({ preventScroll: true });
    else surface.current?.focus();
  }, [documentOpen, pagePreview, view]);

  useLayoutEffect(() => {
    const pendingFocus = pendingSaveAsFocus.current;
    if (saveAs || !pendingFocus) return;
    pendingSaveAsFocus.current = null;
    // Restore during the close commit; a delayed callback could steal a newer
    // title/Find focus or lose the first key after dismissing the dialog.
    if (document.activeElement !== pendingFocus.previous && document.activeElement !== document.body) return;
    const { requested } = pendingFocus;
    const current = viewRef.current;
    // Closed details can retain nonzero client rectangles for their hidden
    // contents. A menu invocation must return to its visible summary.
    const target = requested.target && documentMenu.current?.contains(requested.target)
      ? documentMenu.current.querySelector('summary') : requested.target;
    if (requested.editor && current?.sessionId === requested.sessionId
      && current.documentId === requested.documentId && documentOpenRef.current && !previousPreview.current) {
      surface.current?.focus();
    } else if (!requested.editor && target?.isConnected && target.getClientRects().length) {
      target.focus({ preventScroll: true });
    } else {
      documentMenu.current?.querySelector('summary')?.focus({ preventScroll: true });
    }
  }, [saveAs]);

  const loadPageLayout = useCallback((origin: LayoutOrigin) => {
    const client = engine.current;
    if (!client || !documentOpenRef.current || client.view.sessionId !== origin.sessionId
      || client.view.revision !== origin.revision || client.view.documentId !== origin.documentId) {
      throw new Error('The document changed while preparing page preview. Return to editing and try again.');
    }
    return client.layout();
  }, []);

  const loadSelectionGeometry = useCallback((origin: LayoutOrigin) => {
    const client = engine.current;
    if (!client || !documentOpenRef.current || client.view.sessionId !== origin.sessionId
      || client.view.revision !== origin.revision || client.view.documentId !== origin.documentId) {
      throw new Error('The document changed while preparing its selection. Try the action again.');
    }
    return client.selectionGeometry();
  }, []);

  const currentEngineView = useCallback(() => documentOpenRef.current ? engine.current?.view ?? null : null, []);

  const findText = useCallback((query: string) => {
    if (!engine.current || !documentOpenRef.current) throw new Error('Open a document before searching.');
    return engine.current.find(query);
  }, []);

  const acceptEditingPageInfo = useCallback((info: PageInfo) => {
    editingPageInfo.current = info;
    if (!previousPreview.current && documentOpenRef.current) setPageInfo(info);
  }, []);

  const acceptPreviewPageInfo = useCallback((info: PageInfo) => {
    if (previousPreview.current && documentOpenRef.current) setPageInfo(info);
  }, []);

  function togglePagePreview() {
    if (!viewRef.current || !documentOpenRef.current || busy || composing) return;
    setPagePreview((active) => !active);
  }

  function setDirty(value: boolean) {
    dirtyRef.current = value;
    setDirtyState(value);
  }

  function updateView(next: WriterView, trackChange = true) {
    const previous = viewRef.current;
    const changed = trackChange && (previous?.revision !== next.revision
      || previous.sessionId !== next.sessionId || previous.documentId !== next.documentId);
    viewRef.current = next;
    setView(next);
    if (changed) {
      setDirty(true);
      saveController.current?.changed();
    }
    return next;
  }

  useEffect(() => {
    let canceled = false;
    let client: EngineClient | null = null;
    const localStore = new WriterStorage();
    storage.current = localStore;
    const saver = new WriterSaveController({
      storage: localStore,
      current: () => {
        const active = engine.current;
        const current = viewRef.current;
        if (!active || !current || !documentOpenRef.current) return null;
        return { sessionId: current.sessionId, documentId: current.documentId,
          revision: current.revision, title: current.title, serialize: () => active.serialize() };
      },
      onState: (next) => {
        setSaveState(next);
        dirtyRef.current = next.dirty;
        setDirtyState(next.dirty);
        setSavedLocally(next.savedLocally);
        setSaveConflict(next.error instanceof StorageError && next.error.code === 'conflict');
      },
      onCommit: (commit) => {
        if (commit.current) setNotice('Saved on this device');
      },
    });
    saveController.current = saver;
    void EngineClient.create((progress) => { if (!canceled) setFontProgress(progress); }).then((created) => {
      client = created;
      if (canceled) { created.dispose(); return; }
      engine.current = created;
      viewRef.current = created.view;
      setView(created.view);
      if (created.startupWarnings.length) setNotice(created.startupWarnings.join(' '));
      saver.reset(null);
    }).catch((failure: unknown) => {
      if (!canceled) setStartupError(message(failure));
    });
    return () => {
      canceled = true;
      saver.dispose();
      saveController.current = null;
      engine.current?.dispose();
      client?.dispose();
      engine.current = null;
      localStore.close();
    };
  }, [startupAttempt]);

  useEffect(() => {
    function beforeUnload(event: BeforeUnloadEvent) {
      if (dirtyRef.current) { event.preventDefault(); event.returnValue = ''; }
    }
    window.addEventListener('beforeunload', beforeUnload);
    function visibilityChanged() {
      if (document.visibilityState === 'hidden') void saveController.current?.flushPending();
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, []);

  useEffect(() => {
    const menu = documentMenu.current;
    const panel = menu?.querySelector<HTMLElement>('.document-menu-panel');
    const visual = window.visualViewport;
    function closeMenu(event: PointerEvent) {
      if (event.target instanceof Node && !documentMenu.current?.contains(event.target)) {
        documentMenu.current?.removeAttribute('open');
      }
    }
    function fitMenu() {
      if (!menu?.open || !panel) return;
      const anchor = menu.getBoundingClientRect();
      const visibleTop = visual?.offsetTop ?? 0;
      const bottom = visibleTop + (visual?.height ?? window.innerHeight);
      const top = Math.max(anchor.bottom + 8, visibleTop + 8);
      panel.style.top = `${top - anchor.top}px`;
      panel.style.setProperty('--document-menu-height', `${Math.max(0, bottom - top - 8)}px`);
    }
    document.addEventListener('pointerdown', closeMenu);
    menu?.addEventListener('toggle', fitMenu);
    window.addEventListener('resize', fitMenu);
    visual?.addEventListener('resize', fitMenu);
    visual?.addEventListener('scroll', fitMenu);
    return () => {
      document.removeEventListener('pointerdown', closeMenu);
      menu?.removeEventListener('toggle', fitMenu);
      window.removeEventListener('resize', fitMenu);
      visual?.removeEventListener('resize', fitMenu);
      visual?.removeEventListener('scroll', fitMenu);
    };
  }, []);

  function compositionChanged(active: boolean) {
    compositionActive.current = active;
    setComposing(active);
    saveController.current?.setComposing(active);
  }

  function command(input: WriterCommand): WriterView | undefined {
    try {
      if (!engine.current) return;
      const next = updateView(engine.current.command(input));
      setError('');
      return next;
    } catch (failure) {
      setError(message(failure));
      return;
    }
  }

  function interact(action: LayoutAction, expectedOrigin?: LayoutOrigin): WriterView | undefined {
    try {
      if (!engine.current) return;
      const next = updateView(engine.current.interact(action, {}, expectedOrigin));
      setError('');
      return next;
    } catch (failure) {
      setError(message(failure));
      return;
    }
  }

  function documentAction(action: () => void) {
    documentMenu.current?.removeAttribute('open');
    // Native dialogs must return to a visible opener, not a now-hidden item.
    documentMenu.current?.querySelector('summary')?.focus({ preventScroll: true });
    action();
  }

  function openHyperlink() {
    const current = viewRef.current;
    if (!documentOpenRef.current || !current || !engine.current || composing || busy) return;
    try {
      const label = engine.current.selectedText();
      setHyperlinkDialog({
        label, initialLabel: label, url: current.format.hyperlink ?? 'https://',
        existing: !!current.format.hyperlink, selection: current.selection,
        origin: { sessionId: current.sessionId, documentId: current.documentId,
          revision: current.revision },
      });
      setError('');
    } catch (failure) {
      setError(message(failure));
    }
  }

  function submitHyperlink(remove = false) {
    const state = hyperlinkDialog;
    const current = viewRef.current;
    if (!state || !current || !engine.current || busy || composing) return;
    if (state.origin.sessionId !== current.sessionId ||
      state.origin.documentId !== current.documentId ||
      state.origin.revision !== current.revision) {
      setError('The document changed while editing the link. Close and reopen this dialog.');
      return;
    }
    const url = remove ? null : state.url.trim();
    if (!remove && !safeHyperlink(url ?? '')) {
      setError('Enter a full http:// or https:// address without spaces or credentials.');
      return;
    }
    const newText = !remove && (state.label !== state.initialLabel ||
      (!state.initialLabel && !state.existing)) ? state.label : undefined;
    if (newText !== undefined && (!newText || newText.length > 2048 ||
      /[\r\n]/.test(newText))) {
      setError('Link text must be a single line of at most 2,048 characters.');
      return;
    }
    const result = command({ type: 'set_hyperlink', url, text: newText,
      selection: state.selection ?? undefined, expectedRevision: state.origin.revision });
    if (result) setHyperlinkDialog(null);
  }

  function openParagraphDialog() {
    const current = viewRef.current;
    if (!current || !documentOpenRef.current || busy || composing) return;
    const format = current.format;
    const fields: ParagraphMetricFields = {
      spacingBeforePt: numericParagraphValue(format.spacingBeforePt),
      spacingAfterPt: numericParagraphValue(format.spacingAfterPt),
      lineSpacingMultiple: numericParagraphValue(format.lineSpacingMultiple),
      indentLeftIn: numericParagraphValue(format.indentLeftIn),
      indentRightIn: numericParagraphValue(format.indentRightIn),
      firstLineIn: numericParagraphValue(format.firstLineIn),
    };
    setParagraphDialog({
      values: { ...fields },
      original: fields,
      selection: current.selection,
      origin: { sessionId: current.sessionId, documentId: current.documentId,
        revision: current.revision },
      error: '',
    });
  }

  function submitParagraphMetrics() {
    const state = paragraphDialog;
    const current = viewRef.current;
    if (!state || !current || busy || composing) return;
    if (current.sessionId !== state.origin.sessionId ||
      current.documentId !== state.origin.documentId ||
      current.revision !== state.origin.revision) {
      setParagraphDialog({ ...state, error: 'The document changed. Close this dialog and try again.' });
      return;
    }
    const edits: Partial<Record<ParagraphMetricKey, number>> = {};
    const limits = [
      ...PARAGRAPH_METRICS,
      { key: 'lineSpacingMultiple' as const, label: 'Line spacing', unit: '', min: 1, max: 3, step: 0.05 },
    ];
    for (const field of limits) {
      const raw = state.values[field.key];
      if (raw === state.original[field.key]) continue;
      const numeric = raw.trim() === '' ? NaN : Number(raw);
      if (!Number.isFinite(numeric) || numeric < field.min || numeric > field.max) {
        setParagraphDialog({ ...state,
          error: `${field.label} must be between ${field.min} and ${field.max}${field.unit ? ' ' + field.unit : ''}.` });
        return;
      }
      edits[field.key] = numeric;
    }
    if (Object.keys(edits).length === 0) {
      setParagraphDialog(null);
      return;
    }
    const result = command({ type: 'set_paragraph_metrics',
      ...edits, selection: state.selection ?? undefined,
      expectedRevision: state.origin.revision });
    if (result) {
      setParagraphDialog(null);
    } else {
      setParagraphDialog({ ...state, error: 'The paragraph change was not applied. Check the document error and try again.' });
    }
  }


  function openPageSetup() {
    const current = viewRef.current;
    if (!current?.pageSetup || !documentOpenRef.current || busy || composing) return;
    const fields = pageFields(current.pageSetup);
    setPageSetupDialog({
      section: current.pageSetup,
      origin: { sessionId: current.sessionId, documentId: current.documentId, revision: current.revision },
      values: fields, original: fields, error: '',
    });
  }

  function changePaper(paper: PaperKind) {
    setPageSetupDialog((state) => {
      if (!state) return state;
      const chosen = PAPERS.find((entry) => entry.key === paper);
      const portrait = state.values.orientation !== 'landscape';
      return { ...state, error: '', values: { ...state.values, paper,
        ...(chosen ? {
          widthIn: inches(portrait ? chosen.width : chosen.height),
          heightIn: inches(portrait ? chosen.height : chosen.width),
        } : {}),
      } };
    });
  }

  function changeOrientation(orientation: PageOrientation) {
    setPageSetupDialog((state) => {
      if (!state || state.values.orientation === orientation) return state;
      return { ...state, error: '', values: { ...state.values, orientation,
        widthIn: state.values.heightIn, heightIn: state.values.widthIn,
      } };
    });
  }

  function submitPageSetup() {
    const state = pageSetupDialog;
    const current = viewRef.current;
    if (!state || !current || busy || composing) return;
    if (current.sessionId !== state.origin.sessionId || current.documentId !== state.origin.documentId
      || current.revision !== state.origin.revision || current.pageSetup?.sectionId !== state.section.sectionId) {
      setPageSetupDialog({ ...state, error: 'The document or active section changed. Reopen Page setup.' });
      return;
    }
    if (JSON.stringify(state.values) === JSON.stringify(state.original)) {
      setPageSetupDialog(null);
      return;
    }
    const value = state.values;
    const parseInches = (entry: string) => entry.trim() ? Number(entry) : NaN;
    const width = parseInches(value.widthIn);
    const height = parseInches(value.heightIn);
    const top = parseInches(value.topIn);
    const right = parseInches(value.rightIn);
    const bottom = parseInches(value.bottomIn);
    const left = parseInches(value.leftIn);
    const numbers = [width, height, top, right, bottom, left];
    if (!numbers.every(Number.isFinite) || width < 3 || width > 22 || height < 3 || height > 22
      || [top, right, bottom, left].some((margin) => margin < 0 || margin > 4)) {
      setPageSetupDialog({ ...state, error: 'Paper dimensions must be 3–22 inches; margins must be 0–4 inches.' });
      return;
    }
    const twips = (number: number) => Math.round(number * 1440);
    const pageSize = { width: twips(width), height: twips(height), orientation: value.orientation };
    const pageMargins = { ...state.section.pageMargins,
      top: twips(top), right: twips(right), bottom: twips(bottom), left: twips(left) };
    if (pageSize.width <= pageMargins.left + pageMargins.right + pageMargins.gutter
      || pageSize.height <= pageMargins.top + pageMargins.bottom) {
      setPageSetupDialog({ ...state, error: 'Margins must leave room for text on the selected paper.' });
      return;
    }
    const next = command({ type: 'set_page_setup',
      sectionId: state.section.sectionId, pageSize, pageMargins, expectedRevision: state.origin.revision });
    if (next) setPageSetupDialog(null);
    else setPageSetupDialog({ ...state, error: 'Page setup was not applied. Check the document error.' });
  }

  function openRemoveSectionBreak() {
    const current = viewRef.current;
    const page = current?.pageSetup;
    if (!current || !page || page.sectionIndex === 0 || !documentOpenRef.current || busy || composing) return;
    setRemoveSectionDialog({
      sectionId: page.sectionId,
      sectionNumber: page.sectionIndex + 1,
      origin: { sessionId: current.sessionId, documentId: current.documentId, revision: current.revision },
      error: '',
    });
  }

  function confirmRemoveSectionBreak() {
    const state = removeSectionDialog;
    const current = viewRef.current;
    if (!state || !current || busy || composing) return;
    if (current.sessionId !== state.origin.sessionId ||
      current.documentId !== state.origin.documentId ||
      current.revision !== state.origin.revision ||
      current.pageSetup?.sectionId !== state.sectionId) {
      setRemoveSectionDialog({ ...state, error: 'The active section changed. Close and reopen this dialog.' });
      return;
    }
    const result = command({ type: 'remove_section_break', sectionId: state.sectionId,
      confirmLayoutChange: true, expectedRevision: state.origin.revision });
    if (result) setRemoveSectionDialog(null);
    else setRemoveSectionDialog({ ...state, error: 'The section break was not removed. Review the error above.' });
  }

  function openFind() {
    if (findOpen && !pagePreview) {
      findPanel.current?.querySelector('input')?.focus({ preventScroll: true });
      return;
    }
    pendingFindFocus.current = true;
    setPagePreview(false);
    setFindOpen(true);
  }

  function changeZoom(direction: -1 | 1) {
    const levels: readonly PreviewZoom[] = ['50', '75', '100', '125', '150', '200'];
    const index = previewZoom === 'fit' ? 2 : levels.indexOf(previewZoom);
    setPreviewZoom(levels[Math.max(0, Math.min(levels.length - 1, index + direction))] ?? '100');
  }

  function replaceSession(next: WriterView, source: SaveAssociation | null, info: string) {
    // Complete native return focus before capturing the replacement's origin.
    // Busy state may already have blurred a disabled dialog button; close owned
    // stacked dialogs from the top, rather than relying on the active element.
    const dialogs = documentMenu.current?.closest('.writer-app')?.querySelectorAll<HTMLDialogElement>('dialog[open]');
    Array.from(dialogs ?? []).reverse().forEach((dialog) => dialog.close());
    replacementFocus.current = { previous: document.activeElement };
    setSavedLocally(source !== null);
    updateView(next, false);
    setDirty(false);
    documentOpenRef.current = true;
    saveController.current?.reset(source);
    setDocumentOpen(true);
    setSaveConflict(false);
    setError('');
    setNotice(info);
    setLibrary(null);
    setFindOpen(false);
  }

  /** The ProairetOS file the open document came from or was last saved to. */
  function linkedFile(): FilesLink | null {
    const link = filesLinkRef.current;
    return link && link.sessionId === viewRef.current?.sessionId ? link : null;
  }

  function linkFile(link: FilesLink | null) {
    filesLinkRef.current = link;
    setFilesLink(link);
  }

  function guardReplacement(action: () => void | Promise<void>) {
    if (composing || busy) return;
    const link = linkedFile();
    if (dirtyRef.current || (link && link.revision !== viewRef.current?.revision)) {
      pending.current = action;
      // The person decides about these changes; a pending autosave must not decide first.
      saveController.current?.cancelPending();
      setUnsavedDialog(true);
    } else void action();
  }

  function newDocument() {
    guardReplacement(() => {
      if (engine.current) replaceSession(engine.current.command({ type: 'new_document' }), null, 'New document');
    });
  }

  async function saveDocument(): Promise<boolean> {
    if (!saveController.current || !engine.current || !viewRef.current || !documentOpen || composing || busy) return false;
    setBusy(true);
    setError('');
    try {
      return await saveController.current.flush();
    } catch (failure) {
      setError(`${message(failure)} Your document is still open and unchanged. You can also export a Writer file.`);
      return false;
    } finally { setBusy(false); }
  }

  async function saveCopy(): Promise<boolean> {
    if (!engine.current || busy || composing) return false;
    try {
      const next = engine.current.command({ type: 'fork_document' });
      setSavedLocally(false);
      updateView(next);
      setSaveConflict(false);
      return await saveDocument();
    } catch (failure) { setError(message(failure)); return false; }
  }

  async function showLibrary() {
    if (!storage.current || busy || composing) return;
    setBusy(true);
    try {
      const listing = await storage.current.list();
      setLibrary(listing.documents);
      setLibraryProblems(listing.problems);
      setError('');
    } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  }

  function openSaved(id: string) {
    guardReplacement(async () => {
      if (!storage.current || !engine.current) return;
      const origin = viewRef.current;
      setBusy(true);
      setOpening(true);
      try {
        const record = await storage.current.load(id);
        if (viewRef.current?.revision !== origin?.revision || viewRef.current?.sessionId !== origin?.sessionId) {
          throw new Error('Your document changed while opening. Try opening again after saving your changes.');
        }
        const next = engine.current.open(record.bytes, record.id);
        replaceSession(next, { sessionId: next.sessionId, id: record.id, etag: record.etag }, 'Opened from this device');
      } catch (failure) { setError(message(failure)); }
      finally { setBusy(false); setOpening(false); }
    });
  }

  function linkOpened(next: WriterView, format: DocumentFormat, name?: string, from?: { fileId: string; place?: string }) {
    linkFile(from ? { sessionId: next.sessionId, fileId: from.fileId, name: name ?? next.title, format,
      place: from.place ?? 'ProairetOS Files', revision: next.revision, accepted: '' } : null);
  }

  function importFile(file: File, from?: { fileId: string; place?: string }) {
    guardReplacement(async () => {
      const active = engine.current;
      const local = storage.current;
      if (!active) return;
      const origin = viewRef.current;
      const wasOpen = documentOpenRef.current;
      let selectedFormat: DocumentFormat | undefined;
      let candidate: EngineClient | null = null;
      const checkOrigin = () => {
        if (engine.current !== active || documentOpenRef.current !== wasOpen
          || viewRef.current?.revision !== origin?.revision || viewRef.current?.sessionId !== origin?.sessionId) {
          throw new Error('Your document changed while importing. Try again after saving your changes.');
        }
      };
      setBusy(true);
      setOpening(true);
      setError('');
      try {
        selectedFormat = fileFormat(file);
        if (selectedFormat === 'pdf') throw new Error('PDF is export only. Open the editable Writer, DOCX, ODT, RTF or TXT source instead.');
        if (file.size > maximumBytes(selectedFormat)) throw new Error(`Graphe opens ${formatName(selectedFormat)} files up to ${maximumBytes(selectedFormat) / 1024 / 1024} MB.`);
        const bytes = new Uint8Array(await file.arrayBuffer());
        checkOrigin();
        if (selectedFormat !== 'writer') {
          if (!local) throw new Error('Local storage is required to preserve the imported document before editing.');
          candidate = await EngineClient.create();
          checkOrigin();
          const next = candidate.importFormat(selectedFormat, bytes, file.name);
          const native = candidate.serialize();
          // A supported import is not activated until the native document and
          // exact original have completed one existing IndexedDB transaction.
          const saved = await local.save({ id: next.documentId, title: next.title, bytes: native }, null);
          checkOrigin();
          engine.current = candidate;
          candidate = null;
          replaceSession(next, { sessionId: next.sessionId, id: saved.id, etag: saved.etag },
            `${formatName(selectedFormat)} imported. ${next.originalSource ? 'The document and its exact original are' : 'The document is'} saved on this device.`);
          linkOpened(next, selectedFormat, file.name, from);
          active.dispose();
        } else {
          const next = active.open(bytes);
          replaceSession(next, null, 'Imported Writer file. Save a local copy to keep it on this device.');
          linkOpened(next, selectedFormat, file.name, from);
        }
      } catch (failure) {
        if (selectedFormat && selectedFormat !== 'writer' && failure instanceof EngineError
          && (failure.compatibility || failure.code === 'unsupported_docx')) {
          setPreservedImport({ file, format: selectedFormat, message: failure.message, report: failure.compatibility });
          setLibrary(null);
        } else setError(`Could not open this file. ${message(failure)}`);
      } finally {
        candidate?.dispose();
        setBusy(false);
        setOpening(false);
      }
    });
  }

  const engineReady = view !== null;
  const importFileRef = useRef(importFile);
  useLayoutEffect(() => { importFileRef.current = importFile; });
  useEffect(() => {
    if (!engineReady) return;
    const open = () => {
      const payload = takeFilesOpen();
      if (!payload) return;
      importFileRef.current(new File([payload.data], payload.name, { type: payload.mime }), payload);
    };
    window.addEventListener('proairetos:files-open', open);
    open();
    return () => window.removeEventListener('proairetos:files-open', open);
  }, [engineReady]);

  function openProairetosSaveAs(selectedFormat?: DocumentFormat, filename?: string) {
    const client = engine.current;
    const current = viewRef.current;
    if (!client || !current || !documentOpen || composing || busy) return;
    const link = linkedFile();
    const sourceFormat = current.originalSource?.format;
    const format = selectedFormat ?? link?.format
      ?? FILE_FORMATS.find((item) => item.format === sourceFormat)?.format ?? (canSaveInPlace() ? 'docx' : 'writer');
    const warnings: Record<string, string[]> = {};
    for (const item of FILE_FORMATS) {
      try { warnings[item.format] = client.assessExport(item.format).warnings.map((warning) => warning.message); }
      catch (failure) { warnings[item.format] = [message(failure)]; }
    }
    exportedCopy.current = null;
    void requestProairetosSaveDialog(filename ?? link?.name ?? safeFilename(current.title, format), format, warnings, link?.fileId)
      .then((receipt) => {
        const copy = exportedCopy.current;
        const place = receipt.place ?? 'ProairetOS Files';
        // A PDF is a copy to read; the document stays linked to its editable file.
        if (copy && copy.format !== 'pdf' && viewRef.current?.sessionId === copy.sessionId) {
          linkFile({ sessionId: copy.sessionId, fileId: receipt.fileId, name: receipt.name ?? safeFilename(current.title, copy.format),
            format: copy.format, place, revision: copy.revision, accepted: copy.warnings });
        }
        setNotice(`Saved to ${place}.`);
      })
      .catch((failure) => { if (!(failure instanceof SaveCanceled)) setError(message(failure)); });
  }

  /** Save: this device first, then the file the document is linked to in ProairetOS. */
  async function saveCommand(): Promise<boolean> {
    const saved = await saveDocument();
    const client = engine.current;
    const current = viewRef.current;
    if (!canSaveInPlace() || !client || !current || !documentOpenRef.current || compositionActive.current) return saved;
    const link = linkedFile();
    if (!link) { openProairetosSaveAs(); return saved; }
    if (link.revision === current.revision && saved) { setNotice(`Saved to ${link.place}.`); return true; }
    let exported: ReturnType<typeof exportForFiles>;
    try { exported = exportForFiles(client, link.format); }
    catch (failure) { setError(message(failure)); return false; }
    // A format that leaves something out is confirmed once, in the Save As dialog.
    if (exported.warnings !== '' && exported.warnings !== link.accepted) {
      openProairetosSaveAs(link.format, link.name);
      return saved;
    }
    setBusy(true);
    setError('');
    try {
      const receipt = await saveToProairetos(link.name, link.format, exported.bytes, link.fileId);
      if (linkedFile() !== link) return false;
      const place = receipt.place ?? link.place;
      linkFile({ ...link, fileId: receipt.fileId, name: receipt.name ?? link.name, place, revision: current.revision });
      setNotice(`Saved to ${place}.`);
      return true;
    } catch (failure) {
      setError(message(failure));
      return false;
    } finally { setBusy(false); }
  }

  useEffect(() => {
    const exportRequest = (event: Event) => {
      const { requestId, name, format } = (event as CustomEvent<FilesExportRequest>).detail;
      try {
        if (!engine.current || !documentOpenRef.current) throw new Error('No document is open.');
        const { bytes, warnings } = exportForFiles(engine.current, format as DocumentFormat);
        exportedCopy.current = { revision: viewRef.current?.revision ?? '', sessionId: viewRef.current?.sessionId ?? '', format: format as DocumentFormat, warnings };
        sendProairetosExport(requestId, name, format, bytes, linkedFile()?.fileId);
      } catch (failure) { failProairetosExport(requestId, message(failure)); }
    };
    const saveRequest = () => void saveCommand();
    window.addEventListener('proairetos:files-export', exportRequest);
    window.addEventListener('proairetos:files-save', saveRequest);
    return () => {
      window.removeEventListener('proairetos:files-export', exportRequest);
      window.removeEventListener('proairetos:files-save', saveRequest);
    };
  });

  function exportWriterFile() {
    if (!engine.current || !viewRef.current || !documentOpen || composing) return;
    try {
      const bytes = engine.current.serialize();
      download(new Blob([bytes.slice().buffer], { type: formatMediaType('writer') }), safeFilename(viewRef.current.title, 'writer'));
      setExportDisclosure(false);
      setNotice('Graphe copy ready. Export does not replace your local save.');
    } catch (failure) { setError(message(failure)); }
  }

  function exportFile() {
    if (viewRef.current?.originalSource) {
      setError('');
      setExportDisclosure(true);
    }
    else exportWriterFile();
  }

  function reviewSaveAs(selectedFormat?: DocumentFormat, filename?: string) {
    const client = engine.current;
    const current = viewRef.current;
    if (!client || !current || !documentOpen || composing || busy) return;
    if (canSaveToProairetos()) { openProairetosSaveAs(selectedFormat, filename); return; }
    const sourceFormat = current.originalSource?.format;
    const format = selectedFormat ?? FILE_FORMATS.find((item) => item.format === sourceFormat)?.format ?? 'writer';
    let assessment: ExportAssessment | null = null;
    let failureMessage = '';
    try { assessment = client.assessExport(format); }
    catch (failure) { failureMessage = message(failure); }
    rememberSaveAsFocus();
    setError('');
    setSaveAs({ format, filename: filename ?? safeFilename(current.title, format), assessment, error: failureMessage });
  }

  function rememberSaveAsFocus() {
    if (saveAs || !viewRef.current) return;
    const active = document.activeElement;
    const target = active instanceof HTMLElement && active !== document.body && active.getClientRects().length
      && !documentMenu.current?.contains(active)
      ? active : documentMenu.current?.querySelector('summary') ?? null;
    saveAsReturnFocus.current = { target, editor: target?.getAttribute('data-testid') === 'editor',
      sessionId: viewRef.current.sessionId, documentId: viewRef.current.documentId };
  }

  function closeSaveAs() {
    // This is a fixed interface ID, independent of native document identifiers.
    // Close before unmount so the native dialog's later cleanup cannot replace
    // the deliberate focus restoration with its now-hidden menu trigger.
    document.getElementById('save-as-format')?.closest('dialog')?.close();
    if (saveAsReturnFocus.current) {
      pendingSaveAsFocus.current = { previous: document.activeElement, requested: saveAsReturnFocus.current };
      saveAsReturnFocus.current = null;
    }
    setSaveAs(null);
  }

  function changeSaveAsFormat(format: DocumentFormat) {
    const filename = safeFilename((saveAs?.filename ?? viewRef.current?.title ?? '')
      .replace(/\.(writer|docx|odt|rtf|txt|pdf)$/i, ''), format);
    reviewSaveAs(format, filename);
  }

  function downloadSaveAs() {
    const current = saveAs;
    if (!engine.current || !current?.assessment || !documentOpen || composing || busy) return;
    try {
      // Save copy confirms the brief warning already shown for this revision.
      // A download never changes the native local save/etag association.
      const bytes = engine.current.exportFormat(current.format, current.assessment.warnings.length > 0, current.assessment);
      const filename = safeFilename(current.filename.replace(/\.(writer|docx|odt|rtf|txt|pdf)$/i, ''), current.format);
      download(new Blob([bytes.slice().buffer], { type: formatMediaType(current.format) }), filename);
      closeSaveAs();
      setNotice(`${formatName(current.format)} copy ready. This does not replace your local Writer save.`);
    } catch (failure) {
      setSaveAs({ ...current, assessment: null, error: message(failure) });
    }
  }

  function exportWordFile() {
    if (!engine.current || !viewRef.current || !documentOpen || composing) return;
    try {
      const assessment = engine.current.assessExport('docx');
      if (assessment.warnings.length) {
        rememberSaveAsFocus();
        setSaveAs({ format: 'docx', filename: safeFilename(viewRef.current.title, 'docx'), assessment, error: '' });
        return;
      }
      const bytes = engine.current.exportFormat('docx', false, assessment);
      download(new Blob([bytes.slice().buffer], { type: DOCX_MEDIA_TYPE }), safeFilename(viewRef.current.title, 'docx'));
      setNotice('Word copy ready from current supported content. Export does not replace your local save.');
    } catch (failure) { setError(message(failure)); }
  }

  function downloadOriginal() {
    const source = viewRef.current?.originalSource;
    if (!engine.current || !source || !documentOpen || composing) return;
    try {
      const bytes = engine.current.exportOriginal();
      download(new Blob([bytes.slice().buffer], { type: formatMediaType(source.format) }), source.filename);
      setNotice('Exact original ready. Later edits are available through Save as and Save.');
    } catch (failure) { setError(message(failure)); }
  }

  function closeDocument() {
    guardReplacement(() => {
      setPagePreview(false);
      setFindOpen(false);
      documentOpenRef.current = false;
      saveController.current?.reset(null);
      setDocumentOpen(false);
      setDirty(false);
      setNotice('Document closed');
    });
  }

  function keepEditing() {
    pending.current = null;
    setUnsavedDialog(false);
    saveController.current?.resume();
  }

  function finishPending() {
    const action = pending.current;
    pending.current = null;
    setUnsavedDialog(false);
    void action?.();
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || composing) return;
      // An application shortcut must not reset an active format review, stack
      // another modal, or move focus behind the dialog into the editor.
      if (document.querySelector('dialog[open]')) {
        if (['s', 'o', 'f'].includes(event.key.toLowerCase())) event.preventDefault();
        return;
      }
      if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (event.shiftKey) reviewSaveAs(); else void saveCommand();
      }
      if (event.key.toLowerCase() === 'o') { event.preventDefault(); void showLibrary(); }
      if (event.key.toLowerCase() === 'f' && documentOpen && view) {
        event.preventDefault();
        openFind();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });

  const mobileFormattingPointer = useRef(false);
  function format(input: WriterCommand, refocus = true) {
    const next = command(input);
    // Focus synchronously; a deferred callback could steal focus from the next
    // keyboard control. The surface restores the new Rust selection on update.
    // A mobile toolbar tap can blur the hidden IME input before click fires.
    // Rust retains the selection; forcing focus from that click reopens the
    // software keyboard and can shift the viewport on iOS and Android.
    // Keep the existing desktop keyboard/mouse behavior.
    if (refocus && next && !mobileFormattingPointer.current) surface.current?.focus();
  }

  function insertTable() {
    if (!tableDialog) return;
    const next = command({ type: 'insert_table', rows: tableDialog.rows, columns: tableDialog.columns,
      expectedRevision: tableDialog.revision });
    if (next) {
      pendingTableFocus.current = true;
      setTableDialog(null);
    }
  }

  function chooseImage() {
    const client = engine.current;
    const current = viewRef.current;
    if (!client || !current || !documentOpenRef.current || busy || compositionActive.current || current.table || current.selectedImageId) return;
    imageReadOrigin.current = { client, view: current };
    imageInput.current?.click();
  }

  async function insertImageFile(file: File) {
    const pendingImage = imageReadOrigin.current;
    imageReadOrigin.current = null;
    if (!pendingImage) return;
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error('Choose a PNG or JPEG image of at most 8 MiB.');
      const bytes = new Uint8Array(await file.arrayBuffer());
      const current = viewRef.current;
      if (engine.current !== pendingImage.client || !current || !documentOpenRef.current || compositionActive.current
        || current.sessionId !== pendingImage.view.sessionId || current.documentId !== pendingImage.view.documentId
        || current.revision !== pendingImage.view.revision
        || JSON.stringify(current.selection) !== JSON.stringify(pendingImage.view.selection)
        || current.selectedImageId !== pendingImage.view.selectedImageId) {
        throw new Error('The document or selection changed while the image was being read. Choose its insertion point and try again.');
      }
      const next = updateView(pendingImage.client.insertImage(bytes, pendingImage.view));
      surface.current?.syncView(next);
      surface.current?.focusDocument?.();
      setError('');
      const inserted = next.images?.find((image) => image.id === next.selectedImageId);
      setNotice(inserted?.colorApproximation
        ? 'Image added with approximated colors or precision. Native documents retain its original bytes and metadata.'
        : 'Image added. Native documents retain its original bytes and metadata.');
    } catch (failure) { setError(message(failure)); }
  }

  function openImageProperties() {
    const current = viewRef.current;
    const image = current?.images?.find((item) => item.id === current.selectedImageId);
    if (!image || !current || compositionActive.current) return;
    setError('');
    setImageDialog({ image, origin: current, width: String(image.widthPt), height: String(image.heightPt),
      lock: true, altText: image.altText, alignment: image.alignment });
  }

  function applyImageProperties() {
    const value = imageDialog;
    const current = viewRef.current;
    if (!value || !current) return;
    if (current.sessionId !== value.origin.sessionId || current.documentId !== value.origin.documentId
      || current.revision !== value.origin.revision || current.selectedImageId !== value.image.id) {
      setError('The selected image changed. Close these properties and try again.');
      return;
    }
    const next = command({ type: 'update_image', expectedRevision: value.origin.revision,
      ...(Number(value.width) !== value.image.widthPt ? { widthPt: Number(value.width) } : {}),
      ...(!value.lock && Number(value.height) !== value.image.heightPt ? { heightPt: Number(value.height) } : {}),
      lockAspect: value.lock, altText: value.altText, alignment: value.alignment });
    if (next) setImageDialog(null);
  }

  function imageBackToText() {
    const next = command({ type: 'move_image_cursor', direction: 'forward' });
    if (next) { surface.current?.syncView(next); surface.current?.focus(); }
  }

  // Read-only outline; all navigation and offsets remain under Rust control.
  const outlineItems = view?.paragraphs.flatMap((paragraph) => {
    const styleName = view.styles.find((style) => style.id === paragraph.styleId)?.name ?? '';
    if (!/^(heading(?:\s+\d+)?|title)$/i.test(styleName)) return [];
    const label = paragraph.runs.map((run) => run.text).join('').trim();
    return label ? [{ id: paragraph.id, label, styleName }] : [];
  }) ?? [];
  function jumpToHeading(paragraphId: string) {
    const current = viewRef.current;
    if (!current || !documentOpenRef.current || busy || compositionActive.current) return;
    const point = { paragraphId, utf16: 0 };
    const next = command({ type: 'set_selection', selection: { anchor: point, focus: point },
      expectedRevision: current.revision });
    if (next) {
      surface.current?.syncView(next);
      setOutlineOpen(false);
      surface.current?.revealSelection?.(next);
    }
  }

  // Show built-in headings even in unstyled files; the engine only creates a
  // named style when it is applied, preserving imported originals on open.
  const missingHeadingLevels = ([1, 2, 3] as const).filter((level) =>
    !view?.styles.some((style) => style.name.replace(/[\s_-]/g, '').toLowerCase() === `heading${level}`));
  function chooseParagraphStyle(value: string) {
    const chosen = JSON.parse(value) as string | null;
    if (typeof chosen === 'string' && /^graphe-heading:[123]$/.test(chosen)) {
      format({ type: 'apply_heading', level: Number(chosen.slice(-1)) as 1 | 2 | 3 }, false);
    } else {
      format({ type: 'assign_style', styleId: chosen }, false);
    }
  }

  const unavailable = !view || !documentOpen || busy || composing;
  const selectedImage = view?.images?.find((image) => image.id === view.selectedImageId);
  const imageUrls = imagePresentation.sessionId === view?.sessionId ? imagePresentation.urls : EMPTY_IMAGE_URLS;
  const formatState = view?.format;
  const currentStyleName = formatState?.styleMixed ? 'Mixed styles'
    : view?.styles.find((style) => style.id === formatState?.styleId)?.name ?? 'Paragraph';
  const currentFontName = formatState?.fontFamily ?? 'Font family';
  const styleChoices: PreviewChoice[] = [
    { value: 'null', label: 'Paragraph', sample: 'Paragraph text', group: 'Styles', font: 'Arimo', size: 13 },
    ...missingHeadingLevels.map((level) => ({
      value: JSON.stringify('graphe-heading:' + level), label: 'Heading ' + level,
      sample: 'Heading ' + level, group: 'Headings', font: 'Arimo',
      size: level === 1 ? 18 : level === 2 ? 15 : 13, bold: true,
    })),
    ...(view?.styles ?? []).map((style) => ({
      value: JSON.stringify(style.id), label: style.name, sample: style.name,
      group: /^(heading|title)/i.test(style.name) ? 'Headings' : 'Document styles',
      font: 'Arimo', size: stylePreviewSize(style.name),
      bold: /^(heading|title)/i.test(style.name), note: 'Document style',
    })),
  ];
  const fontChoices: PreviewChoice[] = FONT_GROUPS.flatMap((group) =>
    group.names.map((name) => ({
      value: name, label: bundledFontSample(name), sample: fontVisualLabel(name),
      group: group.label, font: bundledFontPreview(name), size: 19,
    })));
  if (formatState?.fontFamily && !BUNDLED_FONTS.has(formatState.fontFamily)) {
    fontChoices.unshift({
      value: formatState.fontFamily, sample: formatState.fontFamily,
      label: bundledFontSample(formatState.fontFamily),
      group: 'From document', font: bundledFontPreview(formatState.fontFamily), size: 19,
      note: 'Shown in ' + bundledFontPreview(formatState.fontFamily),
    });
  }

  const selectionForBreak = view?.selection;
  const currentParagraph = view?.paragraphs.find((paragraph) => paragraph.id === selectionForBreak?.focus.paragraphId);
  const hasPageBreakBefore = currentParagraph?.format.pageBreakBefore === true;
  const keepTogether = currentParagraph?.format.keepTogether === true;
  const keepWithNext = currentParagraph?.format.keepWithNext === true;
  const canInsertPageBreak = !unavailable && !selectedImage && !view?.table && !!selectionForBreak
    && selectionForBreak.anchor.paragraphId === selectionForBreak.focus.paragraphId
    && selectionForBreak.anchor.utf16 === selectionForBreak.focus.utf16;
  const currentBodyBlockIndex = view?.bodyBlocks?.findIndex((block) =>
    block.id === selectionForBreak?.focus.paragraphId) ?? -1;
  const canInsertSectionBreak = canInsertPageBreak &&
    ((selectionForBreak?.focus.utf16 ?? 0) > 0 ||
      (currentBodyBlockIndex > 0 && view?.bodyBlocks?.[currentBodyBlockIndex - 1]?.sectionId === view?.pageSetup?.sectionId));
  const importWarnings = view?.importWarnings;
  const importWarningCount = (importWarnings?.diagnostics.length ?? 0)
    + (importWarnings?.omittedDiagnostics ?? 0);
  const visibleError = error || (saveState.error
    ? `${message(saveState.error)} Autosave is paused. Your document is still open; retry Save or export a backup.` : '');
  const wordCountLabel = documentOpen && view
    ? `${view.wordCount.toLocaleString()} ${view.wordCount === 1 ? 'word' : 'words'}`
    : null;
  const openLink = filesLink && filesLink.sessionId === view?.sessionId ? filesLink : null;
  const placeUpToDate = openLink !== null && openLink.revision === view?.revision;
  const saveLabel = !documentOpen ? 'No document open'
    : saveState.phase === 'error' ? 'Unsaved · autosave paused'
      : saveState.composing ? 'Composing · not saved'
        : saveState.phase === 'saving' ? 'Saving on this device…'
          : saveState.phase === 'pending' ? 'Unsaved changes · saving soon'
            : dirty ? 'Unsaved changes'
              : openLink ? placeUpToDate ? `Saved to ${openLink.place}` : `Changes not saved to ${openLink.place}`
                : savedLocally ? 'Saved on this device' : 'Not saved yet';
  const placeUnsaved = documentOpen && (dirty || (openLink !== null && !placeUpToDate));
  const placeName = openLink?.name ?? view?.title ?? '';
  useEffect(() => reportFilesState(placeUnsaved, placeName), [placeUnsaved, placeName]);
  return <div className="writer-app" onKeyDownCapture={(event) => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
      && event.key.toLowerCase() === 'k' && !unavailable && !hyperlinkDialog && !paragraphDialog && !pageSetupDialog && !removeSectionDialog && !tableDialog && !imageDialog) {
      event.preventDefault();
      event.stopPropagation();
      openHyperlink();
    }
  }}>
    <header className="top-bar">
      <div className="identity">
        <span className="identity__label">
          <span className="identity__name-row">
            <strong className="identity__name">Graphe</strong>
            <span className="identity__by">by</span>
          </span>
          <span className="identity__publisher">Proairet<span className="identity__os">OS</span></span>
        </span>
      </div>
      <div className="title-area">
        <input aria-label="Document title" className="document-title" placeholder="Untitled document"
          value={documentOpen ? view?.title ?? '' : ''} disabled={unavailable} maxLength={250}
          onChange={(event) => command({ type: 'set_title', title: event.target.value })} />
        <span className="mobile-save-state" aria-live="polite">{saveLabel}</span>
      </div>
      <nav className="file-actions" aria-label="Document actions">
        <button className="desktop-action" disabled={!view || busy || composing} onClick={newDocument}><WriterIcon name="new" /><span>New</span></button>
        <button className="desktop-action" disabled={!view || busy || composing} onClick={() => void showLibrary()}><WriterIcon name="open" /><span>Open</span></button>
        <button className="find-action" aria-label="Find" title="Find in document (Ctrl/⌘ F)" disabled={unavailable}
          onClick={openFind}><WriterIcon name="search" /></button>
        <button className="device-save" aria-label="Save" title={openLink ? `Save to ${openLink.place} (Ctrl/⌘ S)` : 'Save on this device (Ctrl/⌘ S)'} disabled={unavailable}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void saveCommand()}><WriterIcon name="save" /><span className="desktop-label">Save</span></button>
        <details className="document-menu" ref={documentMenu} onBlur={(event) => {
          // Safari can blur the summary without focusing the tapped button.
          // Closing on that ambiguous null target removes it before click.
          // Outside pointerdown and known outside keyboard focus still dismiss.
          if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
            documentMenu.current?.removeAttribute('open');
          }
        }} onKeyDown={(event) => {
          if (event.key === 'Escape') { documentMenu.current?.removeAttribute('open'); documentMenu.current?.querySelector('summary')?.focus(); }
        }}>
          <summary aria-label="Document options" title="Document options"><WriterIcon name="more" /></summary>
          <div className="document-menu-panel" aria-label="Document options">
            <span className="menu-caption">This device</span>
            <button disabled={!view || busy || composing} onClick={() => documentAction(newDocument)}>New document</button>
            <button disabled={!view || busy || composing} onClick={() => documentAction(() => void showLibrary())}>Open document</button>
            <button disabled={unavailable} onClick={() => documentAction(() => reviewSaveAs())}>Save as…</button>
            <button disabled={unavailable} onClick={() => documentAction(exportFile)}>Export</button>
            <button disabled={unavailable} onClick={() => documentAction(exportWordFile)}>Export Word</button>
            {view?.originalSource && <button disabled={unavailable} onClick={() => documentAction(downloadOriginal)}>Download original</button>}
            <button disabled={unavailable} onClick={() => documentAction(togglePagePreview)} aria-pressed={pagePreview}>Page preview</button>
            <button disabled={unavailable} onClick={() => documentAction(closeDocument)}>Close</button>
            <button type="button" onClick={() => documentAction(() => setAboutOpen(true))}>About Graphe</button>
          </div>
        </details>
      </nav>
    </header>
    <nav className="editor-tabs" aria-label="Editor sections">
      <div className={`editor-tab-options editor-tab-options--${activeTab}`}>
        <span className="editor-tab-indicator" aria-hidden="true" />
        {(['write', 'insert', 'layout', 'review'] as const).map((tab) => <button key={tab}
          aria-pressed={activeTab === tab} aria-controls="writer-formatting" onClick={() => setActiveTab(tab)}>
          {tab.charAt(0).toUpperCase() + tab.slice(1)}</button>)}
      </div>
      <span className={`save-state${dirty ? ' is-unsaved' : ''}`} aria-live="polite">
        {saveLabel}
      </span>
    </nav>
    <div id="writer-formatting" ref={ribbonRef} className={`formatting-bar${moreFormatting ? ' show-more-formatting' : ''}`}
      onPointerDownCapture={(event) => { mobileFormattingPointer.current = event.pointerType === 'touch' || event.pointerType === 'pen'; }}
      onKeyDownCapture={() => { mobileFormattingPointer.current = false; }}
      aria-label={`${activeTab.charAt(0).toUpperCase() + activeTab.slice(1)} controls`}>
      <div className="history-controls" role="group" aria-label="History">
        <button aria-label="Undo" title="Undo (Ctrl/⌘ Z)" disabled={unavailable || !view?.canUndo}
          onMouseDown={(event) => event.preventDefault()} onClick={() => format({ type: 'undo' })}><WriterIcon name="undo" /></button>
        <button aria-label="Redo" title="Redo (Ctrl/⌘ Shift Z)" disabled={unavailable || !view?.canRedo}
          onMouseDown={(event) => event.preventDefault()} onClick={() => format({ type: 'redo' })}><WriterIcon name="redo" /></button>
      </div>
      {selectedImage && <div className="format-group image-controls" role="group" aria-label="Image controls">
        <button disabled={unavailable} onClick={openImageProperties}>Image properties…</button>
        <button disabled={unavailable} onClick={() => {
          const next = command({ type: 'delete_image' });
          if (next) { surface.current?.syncView(next); surface.current?.focusDocument?.(); }
        }}>Delete image</button>
        <button disabled={unavailable} onClick={imageBackToText}>Back to text</button>
      </div>}
      {activeTab === 'write' && !selectedImage && <>
        <fieldset disabled={unavailable} className="format-group paragraph-style-control">
          <legend className="visually-hidden">Paragraph style</legend>
          <label className="visually-hidden" htmlFor="paragraph-style">Paragraph style</label>
          <div className="writer-picker-anchor">
          <select id="paragraph-style" className="writer-native-picker" tabIndex={-1}
            aria-label="Paragraph style" title="Apply a named style, or Paragraph for direct formatting"
            value={formatState?.styleMixed ? 'mixed' : JSON.stringify(formatState?.styleId ?? null)}
            onChange={(event) => chooseParagraphStyle(event.target.value)}>
            {formatState?.styleMixed && <option value="mixed" disabled>Mixed styles</option>}
            <option value="null">Paragraph</option>
          {missingHeadingLevels.map((level) => <option key={level} value={JSON.stringify(`graphe-heading:${level}`)}>Heading {level}</option>)}
            {view?.styles.map((style) => <option key={style.id} value={JSON.stringify(style.id)}>{style.name}</option>)}
          </select>
          <VisualPicker title="Styles" triggerLabel={currentStyleName} items={styleChoices}
            selected={formatState?.styleMixed ? 'mixed' : JSON.stringify(formatState?.styleId ?? null)}
            onChoose={chooseParagraphStyle} disabled={unavailable} />
          </div>
        </fieldset>
        <fieldset disabled={unavailable} className="format-group font-selectors advanced-formatting">
          <legend className="visually-hidden">Font</legend>
          <label className="visually-hidden" htmlFor="font-family">Font family</label>
          <div className="writer-picker-anchor">
          <select id="font-family" className="writer-native-picker" tabIndex={-1}
            aria-label="Font family" value={formatState?.fontFamily ?? ''}
            onChange={(event) => format({ type: 'format_character', fontFamily: event.target.value }, false)}>
            {fontOptions(formatState?.fontFamily)}
          </select>
          <VisualPicker title="Fonts"
            triggerLabel={formatState?.fontFamily
              ? fontVisualLabel(commonFontSubstitute(formatState.fontFamily) ?? formatState.fontFamily)
              : currentFontName}
            triggerFont={formatState ? bundledFontPreview(formatState.fontFamily) : undefined} items={fontChoices}
            selected={formatState?.fontFamily ?? ''}
            onChoose={(family) => format({ type: 'format_character', fontFamily: family }, false)}
            disabled={unavailable} />
          </div>
          <label className="visually-hidden" htmlFor="font-size">Font size</label>
          <select id="font-size" aria-label="Font size" value={formatState?.fontSizePt ?? ''}
            onChange={(event) => format({ type: 'format_character', fontSizePt: Number(event.target.value) }, false)}>
            <option value="" disabled>—</option>
            {[...new Set([8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48, 72, ...(formatState?.fontSizePt ? [formatState.fontSizePt] : [])])].sort((a, b) => a - b).map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </fieldset>
        <fieldset disabled={unavailable} className="format-group character-controls">
          <legend className="visually-hidden">Character formatting</legend>
          {(['bold', 'italic', 'underline'] as const).map((property) => <button key={property}
            className={`format-button format-${property}`} aria-label={property.charAt(0).toUpperCase() + property.slice(1)}
            aria-pressed={formatState?.[property] === null ? 'mixed' : !!formatState?.[property]}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => format({ type: 'format_character', [property]: !formatState?.[property] })}>{property === 'bold' ? 'B' : property === 'italic' ? 'I' : 'U'}</button>)}
          <TextColorPicker color={formatState?.color} disabled={unavailable}
            onChoose={(color) => format({ type: 'format_character', color })} />
        </fieldset>
        <fieldset disabled={unavailable} className="format-group list-controls advanced-formatting">
          <legend className="visually-hidden">Lists</legend>
          {(['bullet', 'numbered'] as const).map((list) => <button key={list}
            className="format-button" aria-label={list === 'bullet' ? 'Bulleted list' : 'Numbered list'}
            title={list === 'bullet' ? 'Bulleted list' : 'Numbered list'}
            aria-pressed={formatState?.listMixed ? 'mixed' : formatState?.list === list}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => format({ type: 'set_list', list: formatState?.list === list && !formatState?.listMixed ? null : list })}>
            <WriterIcon name={list === 'bullet' ? 'list-bullet' : 'list-numbered'} />
          </button>)}
        </fieldset>
      </>}
      {!selectedImage && (activeTab === 'write' || activeTab === 'layout') && <fieldset disabled={unavailable}
        className={`format-group alignment-controls${activeTab === 'write' ? ' advanced-formatting' : ''}`}>
          <legend className="visually-hidden">Paragraph alignment</legend>
          {(['left', 'center', 'right', 'justify'] as const).map((alignment) => <button key={alignment}
            className="format-button" aria-label={`Align ${alignment}`} aria-pressed={formatState?.alignment === alignment}
            onMouseDown={(event) => event.preventDefault()} onClick={() => format({ type: 'format_paragraph', alignment })}>
            <AlignmentIcon alignment={alignment} />
          </button>)}
      </fieldset>}
      {activeTab === 'write' && !selectedImage && <button className="more-formatting"
        aria-label={moreFormatting ? 'Hide text formatting' : 'Show text formatting'}
        title={moreFormatting ? 'Hide font and alignment controls' : 'Show font and alignment controls'}
        aria-expanded={moreFormatting}
        onClick={() => setMoreFormatting((value) => !value)}><WriterIcon name="text-format" /></button>}
      {activeTab === 'insert' && !selectedImage && view?.table && <div className="format-group table-controls" role="group" aria-label="Table controls">
        <span className="table-position">Row {view.table.row + 1}, column {view.table.column + 1}</span>
        <button disabled={unavailable} onMouseDown={(event) => event.preventDefault()}
          onClick={() => format({ type: 'table_action', action: 'insert_row_below' })}>Add row below</button>
        <button disabled={unavailable} onMouseDown={(event) => event.preventDefault()}
          onClick={() => format({ type: 'table_action', action: 'insert_column_after' })}>Add column after</button>
        <details className="table-options">
          <summary aria-label="More table commands">More</summary>
          <div className="table-options-panel">
            <button disabled={unavailable} onClick={() => format({ type: 'table_action', action: 'insert_row_above' })}>Add row above</button>
            <button disabled={unavailable} onClick={() => format({ type: 'table_action', action: 'insert_column_before' })}>Add column before</button>
            <button disabled={unavailable || view.table.rowCount <= 1} onClick={() => format({ type: 'table_action', action: 'delete_row' })}>Delete row</button>
            <button disabled={unavailable || view.table.columnCount <= 1} onClick={() => format({ type: 'table_action', action: 'delete_column' })}>Delete column</button>
            <button disabled={unavailable || view.table.columnCount < 2} onClick={() => format({ type: 'table_action', action: 'widen_column' })}>Widen column (12 pt)</button>
            <button disabled={unavailable || view.table.columnCount < 2} onClick={() => format({ type: 'table_action', action: 'narrow_column' })}>Narrow column (12 pt)</button>
            <button disabled={unavailable} onClick={() => format({ type: 'table_action', action: 'equalize_columns' })}>Equal column widths</button>
            <button disabled={unavailable} onClick={() => format({ type: 'table_action', action: 'delete_table' })}>Delete table</button>
          </div>
        </details>
      </div>}
      {activeTab === 'insert' && !selectedImage && <div className="format-group insert-controls" role="group" aria-label="Insert text structure">
        <button disabled={unavailable || !!view?.table || !!view?.selectedImageId}
          onMouseDown={(event) => event.preventDefault()} onClick={chooseImage}><WriterIcon name="image" /> Image…</button>
        <button disabled={unavailable || !!view?.table} onMouseDown={(event) => event.preventDefault()}
          onClick={() => { if (view) { setError(''); setTableDialog({ rows: 2, columns: 2, revision: view.revision }); } }}>
          <WriterIcon name="table" /> Table…</button>
        <button disabled={unavailable} onMouseDown={(event) => event.preventDefault()} onClick={() => format({ type: 'insert_paragraph' })}>Paragraph <kbd>Enter</kbd></button>
        <button disabled={!canInsertSectionBreak} onMouseDown={(event) => event.preventDefault()}
          onClick={() => format({ type: 'insert_section_break' })}>Section break</button>
        <button disabled={!canInsertPageBreak} onMouseDown={(event) => event.preventDefault()}
          onClick={() => format({ type: 'insert_page_break' })}>Page break</button>
        <button disabled={unavailable} onMouseDown={(event) => event.preventDefault()} onClick={() => format({ type: 'insert_line_break' })}>Line break <kbd>Shift Enter</kbd></button>
        <button disabled={unavailable} onMouseDown={(event) => event.preventDefault()}
          onClick={openHyperlink}><WriterIcon name="link" /> Link <kbd>Ctrl K</kbd></button>
      </div>}
      {activeTab === 'layout' && <div className="format-group paragraph-metrics-controls page-setup-controls">
        <button disabled={unavailable} onMouseDown={(event) => event.preventDefault()}
          onClick={openPageSetup}>Page setup…</button>
        {view?.pageSetup && <span className="section-position">
          Section {view.pageSetup.sectionIndex + 1} of {view.pageSetup.sectionCount}
        </span>}
        {!selectedImage && <>
          <button disabled={unavailable || !view?.pageSetup || view.pageSetup.sectionIndex === 0}
            onMouseDown={(event) => event.preventDefault()} onClick={openRemoveSectionBreak}>
            Remove section break…
          </button>
          <button disabled={unavailable} onMouseDown={(event) => event.preventDefault()}
            onClick={openParagraphDialog}>Paragraph spacing &amp; indents…</button>
          <button disabled={unavailable || !view?.selection || !!view?.table}
            aria-pressed={keepTogether} onMouseDown={(event) => event.preventDefault()}
            onClick={() => format({ type: 'set_paragraph_pagination', keepTogether: !keepTogether })}>
            Keep together
          </button>
          <button disabled={unavailable || !view?.selection || !!view?.table}
            aria-pressed={keepWithNext} onMouseDown={(event) => event.preventDefault()}
            onClick={() => format({ type: 'set_paragraph_pagination', keepWithNext: !keepWithNext })}>
            Keep with next
          </button>
          <button disabled={unavailable || !view?.selection || !!view?.table}
            aria-pressed={hasPageBreakBefore} onMouseDown={(event) => event.preventDefault()}
            onClick={() => format({ type: 'set_page_break_before', enabled: !hasPageBreakBefore })}>
            {hasPageBreakBefore ? 'Remove page break' : 'Start on new page'}
          </button>
        </>}
      </div>}
      {activeTab === 'review' && <div className="format-group review-controls" role="group" aria-label="Review document">
        <button disabled={unavailable} onClick={openFind}><WriterIcon name="search" />Find</button>
        <button disabled={unavailable} aria-pressed={pagePreview} onClick={togglePagePreview}>Page preview</button>
      </div>}
      <button className="inspector-toggle" aria-controls="writer-inspector" aria-expanded={inspectorOpen && !selectedImage} disabled={!!selectedImage}
        onClick={() => setInspectorOpen((open) => !open)} title="Toggle formatting inspector">
        {inspectorOpen ? 'Hide details' : 'Details'}
      </button>
    </div>
    {findOpen && view && documentOpen && <div ref={findPanel} className="find-panel"><FindBar view={view} onFind={findText} onCommand={command}
      onClose={() => setFindOpen(false)} onFocusDocument={() => surface.current?.focus()}
      onRevealSelection={(next) => surface.current?.revealSelection?.(next)} /></div>}
    {visibleError && !unsavedDialog && library === null && <div className="error-banner" role="alert"><span>{visibleError}</span>
      {saveConflict && <button onClick={() => void saveCopy()} disabled={busy}>Save a copy</button>}
      {saveState.error && <button disabled={busy || composing} onClick={() => void saveDocument()}>Retry save</button>}
      {error && <button aria-label="Dismiss error" onClick={() => setError('')}>×</button>}</div>}
    {preparedExport && <aside className="prepared-export" aria-label="Prepared export">
      <p role="status"><strong>{preparedExport.filename}</strong> is ready. {preparedExport.automaticFailed
        ? 'Your browser could not start the automatic download. Use a file link.'
        : 'Check Downloads or Files. If no file appeared, use a file link.'}
        <span>This copy does not include later edits and does not replace your local save.</span></p>
      <a href={preparedExport.url} download={preparedExport.filename} target="_blank" rel="noopener">Download file</a>
      <a href={preparedExport.url} target="_blank" rel="noopener">Open copy</a>
      <button className="icon-button" aria-label="Dismiss prepared export" onClick={dismissPreparedExport}>×</button>
    </aside>}
    {documentOpen && importWarnings && importWarningCount > 0 && <aside className="import-notice" aria-label="Import formatting notice" key={view?.sessionId}>
      <p role="status"><strong>Formatting adjusted for editing.</strong> Some original formatting uses disclosed approximations. Your exact original is retained.</p>
      <details>
        <summary>Review {importWarningCount.toLocaleString()} formatting {importWarningCount === 1 ? 'notice' : 'notices'}</summary>
        <ul>{importWarnings.diagnostics.map((warning, index) => <li key={`${warning.kind}-${index}`}>
          <strong>{warning.part}: {warning.path}</strong><span>{warning.message}</span>
        </li>)}</ul>
        {importWarnings.omittedDiagnostics > 0 && <p>{importWarnings.omittedDiagnostics.toLocaleString()} further notices were omitted from this bounded report.</p>}
        <p>Keep the native Writer file or download the original for full source preservation. New exported copies use the current supported document formatting.</p>
      </details>
    </aside>}
    <div className="writer-work-area"><main className="workspace" aria-label="Document workspace">
      {startupError ? <div className="startup-message" role="alert"><h1>Graphe could not start</h1><p>{startupError}</p><button onClick={() => {
        setStartupError(''); setFontProgress(null); setStartupAttempt((attempt) => attempt + 1);
      }}>Try again</button></div>
        : !view ? <div className="startup-message" role="status"><p>{fontProgress
          ? fontProgress.phase === 'loading' ? `Loading verified fonts (${fontProgress.loaded}/${fontProgress.total})…`
            : 'Preparing the verified font catalog…'
          : 'Opening Graphe…'}</p>{fontProgress?.warning && <p>{fontProgress.warning}</p>}</div>
        : documentOpen ? <><div className="paged-editing-view" hidden={pagePreview}><PagedEditor ref={surface} view={view} onCommand={command} imageUrls={imageUrls}
          getCurrentView={currentEngineView}
          onError={setError} onCompositionChange={compositionChanged} disabled={opening || pagePreview}
          zoom={previewZoom} loadLayout={loadPageLayout} loadGeometry={loadSelectionGeometry}
          onInteraction={interact} onPageInfo={acceptEditingPageInfo}
          onCopy={() => {
            if (!engine.current) throw new Error('Writer is not ready to copy text.');
            return engine.current.selectedText();
          }} /></div>{pagePreview && <PagePreview key={JSON.stringify([view.sessionId, view.revision])}
            sessionId={view.sessionId} revision={view.revision} documentId={view.documentId}
            images={view.images} imageUrls={imageUrls}
            loadLayout={loadPageLayout} zoom={previewZoom} onZoomChange={setPreviewZoom}
            onPageInfo={acceptPreviewPageInfo}
            onClose={togglePagePreview} />}</>
          : <div className="closed-document"><h1>Your document is closed</h1><p>Create a document or open one saved on this device.</p><div><button className="primary-button" onClick={newDocument}>New document</button><button onClick={() => void showLibrary()}>Open document</button></div></div>}
    </main>
    {(outlineOpen || (inspectorOpen && !selectedImage)) && <button type="button" className="writer-mobile-sheet-scrim"
      aria-label="Close document tools" onClick={() => { setOutlineOpen(false); setInspectorOpen(false); }} />}
    {outlineOpen && <aside id="graphe-mobile-outline" className="writer-mobile-outline" aria-label="Document outline"
      onKeyDown={(event) => { if (event.key === 'Escape') setOutlineOpen(false); }}>
      <div className="writer-mobile-sheet-handle" aria-hidden="true" />
      <div className="writer-mobile-sheet-title"><h2>Outline</h2>
        <button type="button" aria-label="Close document outline" onClick={() => setOutlineOpen(false)}>×</button>
      </div>
      <div className="writer-outline-list">
        {outlineItems.length === 0 ? <p>Use paragraph heading styles to build an outline.</p>
          : outlineItems.map((item) => <button key={item.id} type="button"
            onClick={() => jumpToHeading(item.id)} disabled={unavailable}>
            <span>{item.label}</span><small>{item.styleName}</small>
          </button>)}
      </div>
    </aside>}
    {inspectorOpen && !selectedImage && <aside id="writer-inspector" className="writer-inspector" aria-label="Formatting inspector"
      onPointerDownCapture={(event) => { mobileFormattingPointer.current = event.pointerType === 'touch' || event.pointerType === 'pen'; }}
      onKeyDownCapture={(event) => { mobileFormattingPointer.current = false; if (event.key === 'Escape') setInspectorOpen(false); }}>
      <div className="writer-mobile-sheet-handle" aria-hidden="true" />
      <div className="writer-inspector-heading">
        <div><span className="writer-inspector-eyebrow">Graphe</span><h2>Formatting</h2></div>
        <button aria-label="Close formatting inspector" onClick={() => {
          ribbonRef.current?.querySelector<HTMLButtonElement>('.inspector-toggle')?.focus({ preventScroll: true });
          setInspectorOpen(false);
        }}>×</button>
      </div>
      <section className="writer-inspector-section" aria-label="Text formatting">
        <h3>Text</h3>
        <label htmlFor="inspector-style">Paragraph style</label>
        <div className="writer-picker-anchor writer-inspector-picker">
        <select id="inspector-style" className="writer-native-picker" tabIndex={-1} disabled={unavailable}
          value={formatState?.styleMixed ? 'mixed' : JSON.stringify(formatState?.styleId ?? null)}
          onChange={(event) => chooseParagraphStyle(event.target.value)}>
          {formatState?.styleMixed && <option value="mixed" disabled>Mixed styles</option>}
          <option value="null">Paragraph</option>
          {missingHeadingLevels.map((level) => <option key={level} value={JSON.stringify(`graphe-heading:${level}`)}>Heading {level}</option>)}
          {view?.styles.map((style) => <option key={style.id} value={JSON.stringify(style.id)}>{style.name}</option>)}
        </select>
        <VisualPicker title="Styles" triggerLabel={currentStyleName} items={styleChoices}
          selected={formatState?.styleMixed ? 'mixed' : JSON.stringify(formatState?.styleId ?? null)}
          onChoose={chooseParagraphStyle} disabled={unavailable} />
        </div>
        <label htmlFor="inspector-font-family">Font family</label>
        <div className="writer-picker-anchor writer-inspector-picker">
        <select id="inspector-font-family" className="writer-native-picker" tabIndex={-1} disabled={unavailable}
          value={formatState?.fontFamily ?? ''}
          onChange={(event) => format({ type: 'format_character', fontFamily: event.target.value }, false)}>
          {fontOptions(formatState?.fontFamily)}
        </select>
        <VisualPicker title="Fonts"
          triggerLabel={formatState?.fontFamily
            ? fontVisualLabel(commonFontSubstitute(formatState.fontFamily) ?? formatState.fontFamily)
            : currentFontName}
          triggerFont={formatState ? bundledFontPreview(formatState.fontFamily) : undefined} items={fontChoices}
          selected={formatState?.fontFamily ?? ''}
          onChoose={(family) => format({ type: 'format_character', fontFamily: family }, false)}
          disabled={unavailable} />
        </div>
        <div className="font-family-preview" aria-label="Typeface sample"
          style={{ fontFamily: `"${bundledFontPreview(formatState?.fontFamily)}", sans-serif` }}>
          <span>{bundledFontSample(formatState?.fontFamily)}</span>
          <small>{fontPreviewDescription(formatState?.fontFamily)}</small>
        </div>
        <label htmlFor="inspector-font-size">Font size</label>
        <select id="inspector-font-size" disabled={unavailable} value={formatState?.fontSizePt ?? ''}
          onChange={(event) => format({ type: 'format_character', fontSizePt: Number(event.target.value) }, false)}>
          <option value="" disabled>Mixed</option>
          {[...new Set([8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48, 72, ...(formatState?.fontSizePt ? [formatState.fontSizePt] : [])])].sort((a, b) => a - b).map((size) => <option key={size} value={size}>{size} pt</option>)}
        </select>
        <div className="writer-inspector-buttons" role="group" aria-label="Text emphasis">
          {(['bold', 'italic', 'underline'] as const).map((property) => <button key={property}
            disabled={unavailable} aria-label={property} aria-pressed={formatState?.[property] === null ? 'mixed' : !!formatState?.[property]}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => format({ type: 'format_character', [property]: !formatState?.[property] })}>
            {property === 'bold' ? 'B' : property === 'italic' ? 'I' : 'U'}
          </button>)}
          <TextColorPicker color={formatState?.color} disabled={unavailable}
            onChoose={(color) => format({ type: 'format_character', color })} />
        </div>
      </section>
      <section className="writer-inspector-section" aria-label="Paragraph formatting">
        <h3>Paragraph</h3>
        <div className="writer-inspector-buttons" role="group" aria-label="Alignment">
          {(['left', 'center', 'right', 'justify'] as const).map((alignment) => <button key={alignment}
            disabled={unavailable} aria-label={`Align ${alignment}`} aria-pressed={formatState?.alignment === alignment}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => format({ type: 'format_paragraph', alignment })}><AlignmentIcon alignment={alignment}/></button>)}
        </div>
        <button className="paragraph-metrics-open" disabled={unavailable}
          onClick={openParagraphDialog}>Spacing and indentation…</button>
      </section>
      <section className="writer-inspector-section">
        <h3>Page</h3>
        <p>Page size and margins follow the document. Use Page preview to inspect the layout.</p>
        <button disabled={unavailable} aria-pressed={pagePreview} onClick={togglePagePreview}>Page preview</button>
      </section>
    </aside>}
    </div>
    <footer className="status-bar">
      <span className="page-status" aria-live="polite">{!documentOpen ? 'No document open'
        : pageInfo.status === 'unavailable' ? 'Pages unavailable'
          : pageInfo.status === 'loading' ? 'Preparing pages…'
            : pageInfo.pageCount === 0 ? 'No pages'
              : `Page ${pageInfo.currentPage ?? '—'} of ${pageInfo.pageCount ?? '—'}`}</span>
      <span className="word-count">{wordCountLabel ?? 'Writer'}</span>
      <span role="status" className="status-message">{saveState.phase === 'error' ? saveLabel : notice || 'Your work stays in this browser · Export for a backup'}</span>
      <div className="zoom-controls" role="group" aria-label="Document zoom">
        {previewZoom === 'fit' && pageInfo.zoomPercent != null && documentOpen
          && <output className="zoom-percentage" aria-label="Zoom percentage">{pageInfo.zoomPercent}%</output>}
        <label className="visually-hidden" htmlFor="document-zoom">Zoom</label>
        <select id="document-zoom" aria-label="Zoom" value={previewZoom} disabled={!documentOpen}
          onChange={(event) => setPreviewZoom(event.target.value as PreviewZoom)}>
          <option value="fit">Fit width</option>{(['50', '75', '100', '125', '150', '200'] as const).map((level) => <option key={level} value={level}>{level}%</option>)}
        </select>
        <button aria-label="Zoom out" disabled={!documentOpen || previewZoom === '50'} onClick={() => changeZoom(-1)}><WriterIcon name="minus" /></button>
        <button aria-label="Zoom in" disabled={!documentOpen || previewZoom === '200'} onClick={() => changeZoom(1)}><WriterIcon name="plus" /></button>
      </div>
    </footer>
    <nav className="writer-mobile-tools" aria-label="Document tools">
      <button type="button" aria-expanded={outlineOpen} aria-controls="graphe-mobile-outline"
        disabled={unavailable || pagePreview}
        onClick={() => { setInspectorOpen(false); setOutlineOpen((open) => !open); }}>
        <WriterIcon name="list-bullet" /><span>Outline</span>
      </button>
      <button type="button" aria-expanded={inspectorOpen && !selectedImage} aria-controls="writer-inspector"
        disabled={unavailable || !!selectedImage}
        onClick={() => { setOutlineOpen(false); setInspectorOpen((open) => !open); }}>
        <WriterIcon name="text-format" /><span>Format</span>
      </button>
      <button type="button" disabled={unavailable}
        onClick={() => { setOutlineOpen(false); setInspectorOpen(false); openFind(); }}>
        <WriterIcon name="search" /><span>Find</span>
      </button>
      <button type="button" disabled={unavailable} aria-pressed={pagePreview}
        onClick={() => { setOutlineOpen(false); setInspectorOpen(false); togglePagePreview(); }}>
        <WriterIcon name="open" /><span>Preview</span>
      </button>
    </nav>
    <input ref={fileInput} type="file" accept={`.writer,.docx,.odt,.rtf,.txt,application/json,${DOCX_MEDIA_TYPE},application/vnd.oasis.opendocument.text,application/rtf,text/rtf,text/plain`} className="visually-hidden" tabIndex={-1} aria-label="Import Writer file"
      onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) importFile(file); }} />
    {library !== null && <Dialog title="Open" onClose={() => setLibrary(null)} busy={busy}>
      {(visibleError || libraryProblems.length > 0) && <div className="dialog-error" role="alert">
        {visibleError && <p>{visibleError}</p>}
        {libraryProblems.length > 0 && <><p>{libraryProblems.length} saved {libraryProblems.length === 1 ? 'document' : 'documents'} couldn’t be read. {libraryProblems.length === 1 ? 'It is' : 'They are'} still on this device.</p>
          {libraryProblems.map((problem, index) => <p key={index}>{problem.message}</p>)}</>}
      </div>}
      <div className="document-library">{library.length === 0 ? <p>{libraryProblems.length ? 'No documents could be read' : 'No saved documents'}</p> : library.map((entry) => <button className="library-entry" key={entry.id} disabled={busy}
        onClick={() => openSaved(entry.id)}><span>{entry.title || 'Untitled document'}</span><time dateTime={new Date(entry.updatedAt).toISOString()}>{new Date(entry.updatedAt).toLocaleString()}</time></button>)}</div>
      <p className="storage-note">Clearing this site’s data deletes these documents.</p>
      <div className="dialog-actions"><button onClick={() => setLibrary(null)} disabled={busy}>Cancel</button>{canSaveInPlace() && <button disabled={busy} onClick={() => { setLibrary(null); browseProairetosFiles(); }}>ProairetOS Files…</button>}<button className="primary-button" disabled={busy} onClick={() => fileInput.current?.click()}>Browse…</button></div>
    </Dialog>}
    {paragraphDialog && <Dialog title="Paragraph" className="save-copy-dialog paragraph-metrics-dialog"
      onClose={() => setParagraphDialog(null)} busy={busy}>
      <form className="paragraph-metrics-form" onSubmit={(event) => {
        event.preventDefault(); submitParagraphMetrics();
      }}>
        <fieldset>
          <legend>Spacing</legend>
          <div className="paragraph-metrics-grid">
            {PARAGRAPH_METRICS.slice(0, 2).map((field) => <label key={field.key}>
              <span>{field.label} ({field.unit})</span>
              <input type="number" inputMode="decimal" step="any" placeholder="Mixed" value={paragraphDialog.values[field.key]}
                onChange={(event) => setParagraphDialog({
                  ...paragraphDialog, error: '', values: { ...paragraphDialog.values,
                    [field.key]: event.target.value },
                })} />
            </label>)}
            <label><span>Line spacing</span>
              <select aria-label="Line spacing" value={paragraphDialog.values.lineSpacingMultiple}
                onChange={(event) => setParagraphDialog({ ...paragraphDialog, error: '',
                  values: { ...paragraphDialog.values, lineSpacingMultiple: event.target.value },
                })}>
                <option value="">Keep current / mixed</option>
                {[...new Set(['1', '1.15', '1.5', '2', '2.5', '3',
                  paragraphDialog.values.lineSpacingMultiple].filter(Boolean))].map((level) =>
                    <option key={level} value={level}>{level}×</option>)}
              </select>
            </label>
          </div>
        </fieldset>
        <fieldset>
          <legend>Indentation</legend>
          <div className="paragraph-metrics-grid">
            {PARAGRAPH_METRICS.slice(2).map((field) => <label key={field.key}>
              <span>{field.label} ({field.unit})</span>
              <input type="number" inputMode="decimal" step="any" placeholder="Mixed" value={paragraphDialog.values[field.key]}
                onChange={(event) => setParagraphDialog({
                  ...paragraphDialog, error: '', values: { ...paragraphDialog.values,
                    [field.key]: event.target.value },
                })} />
            </label>)}
          </div>
        </fieldset>
        <p className="paragraph-metrics-hint">
          A negative first-line value creates a hanging indent. Blank fields keep the
          current value for each paragraph.
        </p>
        {paragraphDialog.error && <p className="dialog-error" role="alert">
          {paragraphDialog.error}
        </p>}
        <div className="dialog-actions">
          <button type="button" onClick={() => setParagraphDialog(null)}>Cancel</button>
          <button type="submit" className="primary-button">Apply</button>
        </div>
      </form>
    </Dialog>}

    {pageSetupDialog && <Dialog title="Page setup" onClose={() => setPageSetupDialog(null)}
      className="save-copy-dialog page-setup-dialog" busy={busy}>
      <form className="paragraph-metrics-form" onSubmit={(event) => { event.preventDefault(); submitPageSetup(); }}>
        <p className="paragraph-metrics-hint">
          Section {pageSetupDialog.section.sectionIndex + 1} of {pageSetupDialog.section.sectionCount}.
          Changes apply to this section only.
        </p>
        <fieldset>
          <legend>Paper</legend>
          <div className="page-setup-choice-grid">
            <label><span>Size</span><select aria-label="Paper size" value={pageSetupDialog.values.paper}
              onChange={(event) => changePaper(event.target.value as PaperKind)}>
              {PAPERS.map((paper) => <option key={paper.key} value={paper.key}>{paper.label}</option>)}
              <option value="custom">Custom size</option>
            </select></label>
            <label><span>Orientation</span><select aria-label="Page orientation" value={pageSetupDialog.values.orientation}
              onChange={(event) => changeOrientation(event.target.value as PageOrientation)}>
              <option value="portrait">Portrait</option><option value="landscape">Landscape</option>
            </select></label>
          </div>
          <div className="page-setup-choice-grid">
            {(['widthIn', 'heightIn'] as const).map((key) => <label key={key}>
              <span>{key === 'widthIn' ? 'Width (in)' : 'Height (in)'}</span>
              <input type="number" inputMode="decimal" step="any" min="3" max="22" required
                value={pageSetupDialog.values[key]} onChange={(event) => setPageSetupDialog({
                  ...pageSetupDialog, error: '', values: { ...pageSetupDialog.values,
                    [key]: event.target.value, paper: 'custom' },
                })} /></label>)}
          </div>
        </fieldset>
        <fieldset>
          <legend>Margins (inches)</legend>
          <div className="page-setup-margins">
            {([
              ['topIn', 'Top'], ['bottomIn', 'Bottom'], ['leftIn', 'Left'], ['rightIn', 'Right'],
            ] as const).map(([key, label]) => <label key={key}><span>{label}</span>
              <input type="number" inputMode="decimal" step="any" min="0" max="4" required
                value={pageSetupDialog.values[key]} onChange={(event) => setPageSetupDialog({
                  ...pageSetupDialog, error: '', values: { ...pageSetupDialog.values,
                    [key]: event.target.value },
                })} /></label>)}
          </div>
        </fieldset>
        <p className="paragraph-metrics-hint">Header, footer and gutter offsets are preserved. Changes are undoable.</p>
        {pageSetupDialog.error && <p className="dialog-error" role="alert">{pageSetupDialog.error}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={() => setPageSetupDialog(null)}>Cancel</button>
          <button type="submit" className="primary-button">Apply page setup</button>
        </div>
      </form>
    </Dialog>}
    {removeSectionDialog && <Dialog title="Remove section break?"
      onClose={() => setRemoveSectionDialog(null)} busy={busy} className="save-copy-dialog">
      <p className="dialog-description">
        Section {removeSectionDialog.sectionNumber} joins the section before it and takes its page size, orientation
        and margins. The content isn’t changed.
      </p>
      {removeSectionDialog.error && <p className="dialog-error" role="alert">{removeSectionDialog.error}</p>}
      <div className="dialog-actions">
        <button onClick={() => setRemoveSectionDialog(null)}>Cancel</button>
        <button className="primary-button" onClick={confirmRemoveSectionBreak}>Remove</button>
      </div>
    </Dialog>}
    <input ref={imageInput} type="file" className="visually-hidden" tabIndex={-1} aria-label="Insert image file"
      accept="image/png,image/jpeg,.png,.jpg,.jpeg" onChange={(event) => {
        const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
        if (file) void insertImageFile(file);
      }} />
    {imageDialog && <Dialog title="Image properties" onClose={() => { setImageDialog(null); setError(''); }} className="save-copy-dialog image-properties-dialog">
      <form onSubmit={(event) => { event.preventDefault(); applyImageProperties(); }}>
        <div className="save-as-fields">
          <label htmlFor="image-width">Width (pt)</label>
          <input id="image-width" type="number" inputMode="decimal" min={0.05} step="any" required
            value={imageDialog.width} onChange={(event) => setImageDialog({ ...imageDialog, width: event.target.value })} />
          <label htmlFor="image-height">Height (pt)</label>
          <input id="image-height" type="number" inputMode="decimal" min={0.05} step="any" required disabled={imageDialog.lock}
            value={imageDialog.height} onChange={(event) => setImageDialog({ ...imageDialog, height: event.target.value })} />
        </div>
        <label className="image-ratio"><input type="checkbox" checked={imageDialog.lock}
          onChange={(event) => setImageDialog({ ...imageDialog, lock: event.target.checked })} />Lock aspect ratio</label>
        {imageDialog.lock && <p className="dialog-description">The height changes with the width.</p>}
        <label htmlFor="image-alignment">Alignment</label>
        <select id="image-alignment" value={imageDialog.alignment} onChange={(event) => setImageDialog({ ...imageDialog,
          alignment: event.target.value as ImageView['alignment'] })}>
          <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
        </select>
        <label htmlFor="image-alt">Alt text</label>
        <textarea id="image-alt" rows={3} maxLength={8192} value={imageDialog.altText}
          onChange={(event) => setImageDialog({ ...imageDialog, altText: event.target.value })} />
        <p className="dialog-description">{imageDialog.image.pixelWidth} × {imageDialog.image.pixelHeight} pixels. Graphe documents keep the original image and its metadata.</p>
        {imageDialog.image.colorApproximation && <p className="save-copy-warning" role="note">Colors may look different here than in the original image.</p>}
        {error && <p className="dialog-error" role="alert">{error}</p>}
        <div className="dialog-actions"><button type="button" onClick={() => { setImageDialog(null); setError(''); }}>Cancel</button>
          <button type="submit" className="primary-button" disabled={unavailable}>Apply</button></div>
      </form>
    </Dialog>}
    {tableDialog && <Dialog title="Insert table" onClose={() => { setTableDialog(null); setError(''); }} className="save-copy-dialog table-dialog">
      <form onSubmit={(event) => { event.preventDefault(); insertTable(); }}>
        <div className="save-as-fields">
          <label htmlFor="table-rows">Rows</label>
          <input id="table-rows" type="number" inputMode="numeric" min={1} max={20} step={1} autoFocus required
            value={tableDialog.rows} onChange={(event) => setTableDialog({ ...tableDialog, rows: Number(event.target.value) })} />
          <label htmlFor="table-columns">Columns</label>
          <input id="table-columns" type="number" inputMode="numeric" min={1} max={20} step={1} required
            value={tableDialog.columns} onChange={(event) => setTableDialog({ ...tableDialog, columns: Number(event.target.value) })} />
        </div>
        <p className="dialog-description">The table is added after the current paragraph.</p>
        {error && <p role="alert" className="dialog-error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={() => { setTableDialog(null); setError(''); }}>Cancel</button>
          <button type="submit" className="primary-button" disabled={unavailable}>Insert</button>
        </div>
      </form>
    </Dialog>}
    {hyperlinkDialog && <Dialog title={hyperlinkDialog.existing ? 'Edit link' : 'Insert link'}
      onClose={() => { setHyperlinkDialog(null); setError(''); }} className="save-copy-dialog hyperlink-dialog">
      <form className="hyperlink-fields" onSubmit={(event) => { event.preventDefault(); submitHyperlink(); }}>
        <label htmlFor="hyperlink-label">Text to display</label>
        <input id="hyperlink-label" value={hyperlinkDialog.label} maxLength={2048}
          placeholder={hyperlinkDialog.existing ? 'Existing linked text' : 'Link text'}
          onChange={(event) => setHyperlinkDialog({ ...hyperlinkDialog, label: event.target.value })} />
        <label htmlFor="hyperlink-address">Address</label>
        <input id="hyperlink-address" inputMode="url" autoComplete="url" autoFocus
          value={hyperlinkDialog.url} maxLength={2048}
          onChange={(event) => setHyperlinkDialog({ ...hyperlinkDialog, url: event.target.value })} />
        <p className="dialog-description">Links must start with http:// or https://.</p>
        {error && <p role="alert" className="dialog-error">{error}</p>}
        <div className="dialog-actions">
          {hyperlinkDialog.existing && <>
            <button type="button" onClick={() => {
              const candidate = safeHyperlink(hyperlinkDialog.url) ? hyperlinkDialog.url : null;
              if (candidate) window.open(candidate, '_blank', 'noopener,noreferrer');
            }}>Open link</button>
            <button type="button" onClick={() => submitHyperlink(true)}>Remove link</button>
          </>}
          <button type="button" onClick={() => { setHyperlinkDialog(null); setError(''); }}>Cancel</button>
          <button type="submit" className="primary-button">{hyperlinkDialog.existing ? 'Save' : 'Insert'}</button>
        </div>
      </form>
    </Dialog>}
    {saveAs && <Dialog title="Save as" onClose={closeSaveAs} busy={busy} className="save-copy-dialog">
      <form onSubmit={(event) => { event.preventDefault(); downloadSaveAs(); }}>
      <div className="save-as-fields">
        <label htmlFor="save-as-filename">File name</label>
        <input id="save-as-filename" value={saveAs.filename} maxLength={120} disabled={busy}
          onChange={(event) => setSaveAs({ ...saveAs, filename: event.target.value })} />
        <label htmlFor="save-as-format">Save as type</label>
        <select id="save-as-format" value={saveAs.format} disabled={busy}
          onChange={(event) => changeSaveAsFormat(event.target.value as DocumentFormat)}>
          {FILE_FORMATS.map((item) => <option key={item.format} value={item.format}>{item.label}</option>)}
        </select>
      </div>
      {!!saveAs.assessment?.warnings.length && <p className="save-copy-warning" id="save-copy-warning" role="note" aria-label="Format warning">
        {saveAs.assessment.warnings.map((warning) => warning.message).join(' ')}
      </p>}
      {saveAs.format === 'writer' && view?.originalSource && <p className="save-copy-hint" role="note" aria-label="Original included">
        This file also contains the original you opened, which may include text you deleted.
      </p>}
      {saveAs.error && <div className="dialog-error" role="alert"><p>{saveAs.error}</p>
        <button type="button" disabled={busy} onClick={() => reviewSaveAs(saveAs.format, saveAs.filename)}>Try again</button></div>}
      <div className="dialog-actions"><button type="button" disabled={busy} onClick={closeSaveAs}>Cancel</button>
        <button type="submit" className="primary-button" disabled={busy || !saveAs.assessment}
          aria-describedby={saveAs.assessment?.warnings.length ? 'save-copy-warning' : undefined}>Save</button></div>
      </form>
    </Dialog>}
    {aboutOpen && <Dialog title="About Graphe" onClose={() => setAboutOpen(false)} className="about-graphe-dialog">
      <div className="about-graphe-intro">
        <strong>Graphe</strong>
        <span>Version 0.1.0</span>
        <p>A free word processor from Proairetos.</p>
      </div>
      <section className="about-graphe-section" aria-label="Copyright and ownership">
        <h3>Copyright and ownership</h3>
        <p>© 2026 David Boley</p>
        <p>Graphe is open-source software under the Mozilla Public License 2.0. The Graphe and Proairetos names and logos are not covered by that license. Your documents and original content remain yours.</p>
      </section>
      <section className="about-graphe-section" aria-label="Font substitutions">
        <h3>Fonts and compatibility</h3>
        <p>Graphe bundles open-source fonts, not proprietary Microsoft fonts.
          Arimo (Arial), Tinos (Times New Roman), Carlito (Calibri), and Caladea (Cambria)
          are substitutes. They may look different from the originals. Imported
          font family names are preserved where supported.</p>
      </section>
      <section className="about-graphe-section" aria-label="Licenses and notices">
        <h3>Licenses and notices</h3>
        <a href={grapheLicenseUrl} target="_blank" rel="noopener noreferrer">Graphe software license</a>
        <a href={fontLicensesUrl} target="_blank" rel="noopener noreferrer">Bundled font licenses</a>
        <a href={formatLicensesUrl} target="_blank" rel="noopener noreferrer">Third-party format library notices</a>
        <a href={fontLoadingLicensesUrl} target="_blank" rel="noopener noreferrer">Font loading library notices</a>
        <a href={imageLicensesUrl} target="_blank" rel="noopener noreferrer">Image library notices</a>
        <a href={softwareNoticesUrl} target="_blank" rel="noopener noreferrer">All third-party software notices</a>
        <a href="https://github.com/boleydavid7-gif/Graphe" target="_blank" rel="noopener noreferrer">Source code</a>
        <p>Third-party components retain their respective licenses.</p>
      </section>
      <div className="dialog-actions"><button className="primary-button" onClick={() => setAboutOpen(false)}>Done</button></div>
    </Dialog>}
    {exportDisclosure && <Dialog title="Export with the original?" onClose={() => setExportDisclosure(false)}>
      <p>This file will also contain {view?.originalSource?.filename}, the {view?.originalSource ? formatName(view.originalSource.format) : ''} document you opened.</p>
      <p>The original may include text, images and personal information you deleted. To leave it out, save as another file type.</p>
      {visibleError && <div className="dialog-error" role="alert">{visibleError}</div>}
      <div className="dialog-actions"><button onClick={() => setExportDisclosure(false)}>Cancel</button>
        <button className="primary-button" onClick={exportWriterFile}>Export</button></div>
    </Dialog>}
    {preservedImport && <Dialog title={`Couldn’t open this ${formatName(preservedImport.format)} document`} onClose={() => setPreservedImport(null)}>
      <p>{preservedImport.message}</p>
      <p>The file wasn’t changed or added to your documents.</p>
      <ul className="compatibility-issues">{preservedImport.report?.diagnostics.map((issue, index) =>
        <li key={index}><strong>{issue.part}: {issue.path}</strong><span>{issue.message}</span></li>)}</ul>
      {!!preservedImport.report?.omittedDiagnostics && <p>{preservedImport.report.omittedDiagnostics} more issues aren’t listed.</p>}
      <div className="dialog-actions"><button onClick={() => download(preservedImport.file, preservedImport.file.name)}>Download original</button>
        <button className="primary-button" onClick={() => setPreservedImport(null)}>Close</button></div>
    </Dialog>}
    {unsavedDialog && <Dialog title={`Save changes to ${placeName || 'Untitled document'}?`} onClose={keepEditing} busy={busy}>
      <p>Your changes will be lost if you don’t save them.</p>
      {visibleError && <div className="dialog-error" role="alert"><p>{visibleError}</p>
        {saveConflict && <button disabled={busy} onClick={() => void saveCopy().then((saved) => {
          if (saved) finishPending();
        })}>Save a separate copy</button>}
      </div>}
      <div className="dialog-actions">
        <button onClick={keepEditing} disabled={busy}>Cancel</button>
        <button className="destructive-button" disabled={busy} onClick={() => { saveController.current?.cancelPending(); finishPending(); }}>Don’t save</button>
        <button className="primary-button" disabled={busy} onClick={() => void saveCommand().then((saved) => {
          const link = linkedFile();
          if (saved && (!link || link.revision === viewRef.current?.revision)) finishPending();
        })}>Save</button>
      </div>
    </Dialog>}
  </div>;
}
