import { Buffer } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseCopybook } from './copybookParser';

/** Decodifica un copybook conservando los BOM UTF-16 y UTF-8 habituales. */
export function decodeCopybookText(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.alloc(buffer.length - 2);
    for (let index = 2; index + 1 < buffer.length; index += 2) {
      swapped[index - 2] = buffer[index + 1];
      swapped[index - 1] = buffer[index];
    }
    return swapped.toString('utf16le');
  }
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return buffer.subarray(3).toString('utf8');
  const sample = buffer.subarray(0, Math.min(buffer.length, 200));
  return sample.filter(byte => byte === 0).length > sample.length / 10 ? buffer.toString('utf16le') : buffer.toString('utf8');
}

/** Carga un copybook y resuelve COPY relativos a su propia carpeta. */
export function parseCopybookWithCopies(copybookPath: string, text: string): ReturnType<typeof parseCopybook> {
  const folder = dirname(copybookPath);
  return parseCopybook(text, {
    copyResolver(copyName) {
      const name = copyName.replace(/^['"]|['"]$/g, '');
      const candidates = [name, `${name}.cpy`, `${name}.cbl`, `${name}.cob`, `${name}.copybook`].map(candidate => join(folder, candidate));
      const file = candidates.find(candidate => existsSync(candidate));
      return file ? decodeCopybookText(readFileSync(file)) : undefined;
    }
  });
}
