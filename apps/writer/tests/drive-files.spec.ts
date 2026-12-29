import { expect, test, type Frame, type Page } from '@playwright/test';

// A stand-in for ProairetOS that keeps one drive file. The iframe is the real
// production build with its engine; no request leaves this machine.
const host = 'https://proairetos.com/__graphe_drive_files';
const writer = 'https://writer.proairetos.com';
const tokens = {
  wall: '#211d19', page: '#302b25', card: '#383129', inset: '#443a30', raised: '#504333',
  mica: '#352d26', ink: '#f3eee5', ink2: '#c9bfae', lamp: '#edc669', onLamp: '#282117',
};
interface Host extends Window {
  sent: { type: string; name?: string; format?: string; fileId?: string; unsaved?: boolean; size?: number }[];
  drive: { conflict: boolean; cancel: boolean };
  post(data: unknown): void;
}
const content = (frame: Frame) => frame.getByRole('textbox', { name: 'Document content', exact: true });
const sent = (page: Page, type: string) => page.evaluate((wanted) =>
  (window as unknown as Host).sent.filter((item) => item.type === wanted), type);

async function openHost(page: Page): Promise<Frame> {
  await page.route(`${writer}/**`, async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: `http://127.0.0.1:4173${url.pathname}${url.search}` }) });
  });
  await page.route(host, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%}</style>
    <iframe title="Graphe" src="${writer}/"></iframe><script>
    window.sent=[];window.drive={conflict:false,cancel:false};
    const child=document.querySelector('iframe');
    window.post=data=>child.contentWindow.postMessage({version:1,...data},'${writer}');
    addEventListener('message',event=>{
      if(event.source!==child.contentWindow||event.origin!=='${writer}')return;
      const data=event.data;
      sent.push({type:data.type,name:data.name,format:data.format,fileId:data.fileId,unsaved:data.unsaved,size:data.data?.byteLength});
      if(data.type==='writer:lamplight-ready')post({type:'proairetos:lamplight',app:'writer',mode:'dark',filesVersion:2,tokens:${JSON.stringify(tokens)}});
      if(data.type==='writer:files-dialog-open')post(drive.cancel
        ?{type:'proairetos:files-save-result',requestId:data.requestId,ok:false,canceled:true}
        :{type:'proairetos:files-export-request',requestId:data.requestId,name:'Chosen name.docx',format:'docx'});
      if(data.type==='writer:files-save-request')post(drive.conflict
        ?{type:'proairetos:files-save-result',requestId:data.requestId,ok:false,message:'Report.docx changed in OneDrive.'}
        :{type:'proairetos:files-save-result',requestId:data.requestId,ok:true,fileId:'drive_file',name:data.name,place:'OneDrive'});
    });</script>` }));
  await page.goto(host);
  await expect.poll(() => page.frames().some((frame) => frame.url() === `${writer}/`)).toBe(true);
  const frame = page.frames().find((candidate) => candidate.url() === `${writer}/`)!;
  await expect(frame.locator('html')).toHaveAttribute('data-writer-appearance', 'dark');
  return frame;
}

async function sendFile(page: Page, name: string, bytes: Uint8Array | Buffer) {
  await page.evaluate(({ name, data }) => {
    const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    (window as unknown as Host).post({ type: 'proairetos:files-open', fileId: 'drive_file', name, mime: '', place: 'OneDrive', data: bytes.buffer });
  }, { name, data: Buffer.from(bytes).toString('base64') });
}

async function type(page: Page, frame: Frame, text: string) {
  await content(frame).focus();
  await page.keyboard.insertText(text);
  await expect(content(frame)).toContainText(text);
}

test('a drive file opens as soon as it is sent and Save replaces that file', async ({ page }) => {
  const frame = await openHost(page);
  await sendFile(page, 'Notes.txt', Buffer.from('From the drive'));
  await expect(content(frame)).toHaveText('From the drive');
  await expect(frame.locator('.save-state')).toHaveText('Saved to OneDrive');
  await type(page, frame, 'Edited ');
  await expect(frame.locator('.save-state')).toHaveText('Changes not saved to OneDrive');
  await expect.poll(async () => (await sent(page, 'writer:files-state')).at(-1)?.unsaved).toBe(true);
  await page.keyboard.press('Control+s');
  await expect(frame.locator('.save-state')).toHaveText('Saved to OneDrive');
  expect(await sent(page, 'writer:files-save-request')).toEqual([
    expect.objectContaining({ name: 'Notes.txt', fileId: 'drive_file', size: 21 })]);
  expect(await sent(page, 'writer:files-dialog-open')).toEqual([]);
  await expect.poll(async () => (await sent(page, 'writer:files-state')).at(-1)).toMatchObject({ unsaved: false, name: 'Notes.txt' });
});

test('a changed drive file is reported and the document stays unsaved there', async ({ page }) => {
  const frame = await openHost(page);
  await sendFile(page, 'Report.txt', Buffer.from('First'));
  await expect(content(frame)).toHaveText('First');
  await page.evaluate(() => { (window as unknown as Host).drive.conflict = true; });
  await type(page, frame, 'Mine ');
  await frame.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(frame.getByRole('alert')).toContainText('Report.docx changed in OneDrive.');
  await expect(frame.locator('.save-state')).toHaveText('Changes not saved to OneDrive');
  // Another file must not replace those changes without asking.
  await sendFile(page, 'Other.txt', Buffer.from('Other'));
  const ask = frame.getByRole('dialog', { name: /^Save changes to / });
  await expect(ask).toBeVisible();
  await page.evaluate(() => { (window as unknown as Host).drive.conflict = false; });
  await ask.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(content(frame)).toHaveText('Other');
});

test('the first Save of a new document asks where, and a later Save does not', async ({ page }) => {
  const frame = await openHost(page);
  await type(page, frame, 'New document');
  await page.evaluate(() => { (window as unknown as Host).drive.cancel = true; });
  await page.keyboard.press('Control+s');
  await expect.poll(async () => (await sent(page, 'writer:files-dialog-open')).length).toBe(1);
  await expect(frame.locator('.save-state')).toHaveText('Saved on this device');
  await expect(frame.getByRole('alert')).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as Host).drive.cancel = false; });
  await page.keyboard.press('Control+s');
  await expect(frame.locator('.save-state')).toHaveText('Saved to OneDrive');
  expect((await sent(page, 'writer:files-dialog-open'))[1]).toMatchObject({ format: 'docx' });
  await type(page, frame, ' again');
  await page.evaluate(() => (window as unknown as Host).post({ type: 'proairetos:files-save' }));
  await expect(frame.locator('.save-state')).toHaveText('Saved to OneDrive');
  expect(await sent(page, 'writer:files-dialog-open')).toHaveLength(2);
  expect((await sent(page, 'writer:files-save-request')).at(-1)).toMatchObject({ name: 'Chosen name.docx', fileId: 'drive_file' });
});
