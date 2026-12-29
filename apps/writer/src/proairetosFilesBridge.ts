/** Only the embedding ProairetOS origin can receive document bytes.
 * No file is sent until the user explicitly saves to ProairetOS. */
const HOSTS = new Set(['https://proairetos.com', 'https://research-and-development-proairetos.boleydavid7.workers.dev']);
const MIB = 1024 * 1024;
/** DOCX, ODT, RTF and TXT. A saved copy must stay small enough to open again. */
export const MAX_IMPORT_BYTES = 10 * MIB;
/** Writer files also carry pictures and the exact imported original. */
export const MAX_NATIVE_BYTES = 32 * MIB;
const FILE_ID = /^[a-zA-Z0-9_-]{1,160}$/;
const FORMATS = new Set(['writer', 'docx', 'odt', 'rtf', 'txt', 'pdf']);
const MIME: Record<string, string> = {
  writer: 'application/json', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text', rtf: 'application/rtf', txt: 'text/plain', pdf: 'application/pdf',
};

export type FilesOpenPayload = { fileId: string; name: string; mime: string; data: ArrayBuffer; place?: string };
/** What the host says it stored. `place` is a location's name, such as OneDrive. */
export interface FilesSaved { readonly fileId: string; readonly name?: string; readonly place?: string }
export interface FilesExportRequest { readonly requestId: string; readonly name: string; readonly format: string }

/** The person closed the host's dialog. Nothing was saved and nothing failed. */
export class SaveCanceled extends Error {
  constructor() { super('Save canceled.'); this.name = 'SaveCanceled'; }
}

let connectedHost: string | null = null;
let savesInPlace = false;
/** A file sent before the editor was ready to open it. */
let arrived: FilesOpenPayload | null = null;
const pending = new Map<string, { resolve: (value: FilesSaved) => void; reject: (reason: Error) => void }>();

export function maximumBytes(format: string): number {
  return format === 'writer' ? MAX_NATIVE_BYTES : MAX_IMPORT_BYTES;
}
function shortText(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= limit ? value : undefined;
}
function formatOf(name: string): string { return name.split('.').at(-1)?.toLowerCase() ?? ''; }

export function installProairetosFilesBridge(): () => void {
  if (window.parent === window) return () => {};
  const receive = (event: MessageEvent) => {
    if (event.source !== window.parent || !HOSTS.has(event.origin)) return;
    const data = event.data;
    if (data?.type === 'proairetos:lamplight' && data.version === 1 && data.app === 'writer') {
      connectedHost = event.origin;
      savesInPlace = data.filesVersion === 2;
      document.documentElement.toggleAttribute('data-files-host', savesInPlace);
      window.parent.postMessage({ type: 'writer:files-ready', version: 1 }, connectedHost);
    }
    if (event.origin !== connectedHost || data?.version !== 1) return;
    if (data.type === 'proairetos:files-open') {
      const payload = data as Partial<FilesOpenPayload>;
      if (typeof payload.fileId !== 'string' || !FILE_ID.test(payload.fileId)
        || typeof payload.name !== 'string' || payload.name.length > 255
        || !/\.(writer|docx|odt|rtf|txt)$/i.test(payload.name)
        || typeof payload.mime !== 'string' || !(payload.data instanceof ArrayBuffer)
        || payload.data.byteLength === 0 || payload.data.byteLength > maximumBytes(formatOf(payload.name))) return;
      arrived = { ...payload, place: shortText(payload.place, 60) } as FilesOpenPayload;
      window.dispatchEvent(new Event('proairetos:files-open'));
      return;
    }
    if (data.type === 'proairetos:files-save') {
      window.dispatchEvent(new Event('proairetos:files-save'));
      return;
    }
    if (data.type === 'proairetos:files-export-request') {
      const { requestId, name, format } = data;
      if (typeof requestId !== 'string' || !pending.has(requestId)
        || typeof name !== 'string' || name.length > 255 || typeof format !== 'string' || !FORMATS.has(format)
        || formatOf(name) !== format) return;
      window.dispatchEvent(new CustomEvent('proairetos:files-export', { detail: { requestId, name, format } }));
      return;
    }
    if (data.type !== 'proairetos:files-save-result' || typeof data.requestId !== 'string') return;
    const waiting = pending.get(data.requestId);
    if (!waiting) return;
    pending.delete(data.requestId);
    if (data.ok === true && typeof data.fileId === 'string' && FILE_ID.test(data.fileId)) {
      waiting.resolve({ fileId: data.fileId, name: shortText(data.name, 255), place: shortText(data.place, 60) });
    } else if (data.canceled === true) waiting.reject(new SaveCanceled());
    else waiting.reject(new Error(shortText(data.message, 400) ?? 'The file could not be saved.'));
  };
  window.addEventListener('message', receive);
  return () => {
    window.removeEventListener('message', receive);
    connectedHost = null;
    arrived = null;
    savesInPlace = false;
    for (const request of pending.values()) request.reject(new Error('ProairetOS connection closed.'));
    pending.clear();
  };
}

/** The host's file to open, once. */
export function takeFilesOpen(): FilesOpenPayload | null {
  const payload = arrived;
  arrived = null;
  return payload;
}
export function canSaveToProairetos(): boolean { return connectedHost !== null && window.parent !== window; }
/** The host can write back to the file a document was opened from. */
export function canSaveInPlace(): boolean { return canSaveToProairetos() && savesInPlace; }

/** Lets the host ask before closing a window whose file is not up to date. */
export function reportFilesState(unsaved: boolean, name: string): void {
  if (canSaveInPlace()) window.parent.postMessage({ type: 'writer:files-state', version: 1, unsaved, name }, connectedHost!);
}
export function browseProairetosFiles(): void {
  if (canSaveInPlace()) window.parent.postMessage({ type: 'writer:files-browse', version: 1 }, connectedHost!);
}

function begin(send: (requestId: string) => void): Promise<FilesSaved> {
  if (!connectedHost) return Promise.reject(new Error('ProairetOS Files is unavailable.'));
  if (pending.size) return Promise.reject(new Error('Another save is in progress.'));
  const requestId = crypto.randomUUID().replace(/-/g, '');
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    try { send(requestId); }
    catch (cause) { pending.delete(requestId); reject(cause instanceof Error ? cause : new Error(String(cause))); }
  });
}

export function requestProairetosSaveDialog(name: string, format: string, warnings: Record<string, string[]>, fileId?: string): Promise<FilesSaved> {
  return begin((requestId) => window.parent.postMessage({
    type: 'writer:files-dialog-open', version: 1, requestId, name, format, warnings, ...(fileId ? { fileId } : {}),
  }, connectedHost!));
}

/** Answers an accepted dialog with the exported document, or with why it could not be exported. */
export function sendProairetosExport(requestId: string, name: string, format: string, data: Uint8Array, fileId?: string): void {
  if (!connectedHost) throw new Error('ProairetOS Files is unavailable.');
  if (!data.byteLength || data.byteLength > maximumBytes(format)) {
    throw new Error(`This document is larger than ${maximumBytes(format) / MIB} MB in this format.`);
  }
  const bytes = data.slice().buffer;
  window.parent.postMessage({
    type: 'writer:files-save-request', version: 1, requestId, name, mime: MIME[format], data: bytes, ...(fileId ? { fileId } : {}),
  }, connectedHost, [bytes]);
}
export function failProairetosExport(requestId: string, message: string): void {
  if (connectedHost) window.parent.postMessage({ type: 'writer:files-export-failed', version: 1, requestId, message }, connectedHost);
}

/** Replaces the file this document is linked to. The host refuses when that file has changed. */
export function saveToProairetos(name: string, format: string, data: Uint8Array, fileId: string): Promise<FilesSaved> {
  return begin((requestId) => sendProairetosExport(requestId, name, format, data, fileId));
}
