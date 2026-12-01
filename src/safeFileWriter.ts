import { constants } from 'node:fs';
import { copyFile, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface SafeWriteResult {
  backupPath: string;
}

/**
 * Guarda en un temporal situado junto al fichero, sincroniza los bytes, crea
 * un backup versionado y reemplaza el original mediante rename en el mismo FS.
 */
export async function safeReplaceFile(filePath: string, contents: Uint8Array, expectedOriginal?: Uint8Array): Promise<SafeWriteResult> {
  const folder = dirname(filePath);
  const name = basename(filePath);
  const suffix = randomBytes(6).toString('hex');
  const temporaryPath = join(folder, `.${name}.record-editor-${suffix}.tmp`);
  const timestamp = new Date().toISOString().replace(/[-:.]/g, '').replace('Z', 'Z');
  const backupPath = join(folder, `${name}.bak.${timestamp}.${suffix}`);
  let temporaryCreated = false;

  try {
    const originalInfo = await stat(filePath);
    if (expectedOriginal) {
      const current = await readFile(filePath);
      if (!current.equals(Buffer.from(expectedOriginal))) {
        throw new Error('El fichero cambió en disco desde que se abrió. Recarga la vista antes de guardar.');
      }
    }

    const temporary = await open(temporaryPath, 'wx', originalInfo.mode);
    temporaryCreated = true;
    try {
      await temporary.writeFile(contents);
      await temporary.sync();
    } finally {
      await temporary.close();
    }

    await copyFile(filePath, backupPath, constants.COPYFILE_EXCL);
    const backup = await open(backupPath, 'r+');
    try { await backup.sync(); } finally { await backup.close(); }

    await rename(temporaryPath, filePath);
    temporaryCreated = false;
    return { backupPath };
  } finally {
    if (temporaryCreated) await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}
