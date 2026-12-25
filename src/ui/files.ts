import type { Upload } from '../shared/types.ts';
import { shell } from './store.ts';

/** Claude reads images at up to about this many pixels on the long edge; more only costs time. */
const MAX_EDGE = 1568;

async function toBase64(blob: Blob): Promise<string> {
  const url = await new Promise<string>((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(r.result as string);
    r.onerror = () => fail(r.error);
    r.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(',') + 1);
}

function draw(bitmap: ImageBitmap, edge: number, type: string): string {
  const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL(type, 0.85);
}

export async function toUpload(file: File): Promise<Upload> {
  const path = shell.pathForFile(file) || undefined;
  const base = { name: file.name || 'Pasted file', mime: file.type || 'application/octet-stream' };
  if (/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    try {
      const bitmap = await createImageBitmap(file);
      const thumb = draw(bitmap, 480, 'image/webp');
      if (Math.max(bitmap.width, bitmap.height) > MAX_EDGE) {
        const data = draw(bitmap, MAX_EDGE, 'image/png');
        return { ...base, mime: 'image/png', data: data.slice(data.indexOf(',') + 1), thumb };
      }
      return { ...base, path, data: await toBase64(file), thumb };
    } catch { /* Not a readable image after all; send it as a file. */ }
  }
  return path ? { ...base, path } : { ...base, data: await toBase64(file) };
}
