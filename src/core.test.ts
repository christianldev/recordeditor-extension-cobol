import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeCopybookText } from './copybookLoader';
import { parseCopybook } from './copybookParser';
import { decodeRecord, encodeRecord } from './recordDecoder';
import { applyRecordChanges } from './recordMutation';
import { detectRecordLayout, readRecordPage } from './recordFile';
import { safeReplaceFile } from './safeFileWriter';

test('copybookLoader decodifica BOM UTF-16LE', () => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('01 CAMPO PIC X(3).', 'utf16le')]);
  assert.equal(decodeCopybookText(bytes), '01 CAMPO PIC X(3).');
});

test('recordDecoder codifica y decodifica DISPLAY y COMP-3', () => {
  const fields = parseCopybook('01 TEXTO PIC X(3).\n01 IMPORTE PIC S9(3)V99 COMP-3.');
  const bytes = encodeRecord(Buffer.alloc(6), fields, ['ABC', '-12.34'], 'ascii');
  assert.deepEqual(decodeRecord(bytes, fields, 'ascii').map(value => value.value), ['ABC', '-12.34']);
});

test('recordMutation edita y agrega registros sin escribir en disco', () => {
  const fields = parseCopybook('01 TEXTO PIC X(4).');
  const original = Buffer.from('UNO \r\nDOS \r\n', 'ascii');
  const result = applyRecordChanges(original, fields, 4, 'ascii', 2, [
    { row: 1, values: ['TWO'] }, { row: 2, values: ['TRES'], isNew: true }
  ]);
  assert.equal(result.addedRecords, 1);
  assert.equal(result.bytes.toString('ascii'), 'UNO \r\nTWO \r\nTRES\r\n');
});

test('recordFile detecta y pagina registros delimitados', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'record-editor-'));
  const file = join(folder, 'records.dat');
  await writeFile(file, Buffer.from('AAA\r\nBBB\r\n', 'ascii'));
  assert.deepEqual(await detectRecordLayout(file, 3), { recordLength: 3, delimiterLength: 2 });
  assert.deepEqual((await readRecordPage(file, 3, 1, 1)).map(value => Buffer.from(value).toString('ascii')), ['BBB']);
});

test('safeFileWriter reemplaza atomically y conserva un backup versionado', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'record-editor-safe-'));
  const file = join(folder, 'records.dat');
  const original = Buffer.from('ORIGINAL', 'ascii');
  await writeFile(file, original);
  const result = await safeReplaceFile(file, Buffer.from('EDITADO', 'ascii'), original);
  assert.equal((await readFile(file)).toString('ascii'), 'EDITADO');
  assert.equal((await readFile(result.backupPath)).toString('ascii'), 'ORIGINAL');
  const files = await readdir(folder);
  assert.match(result.backupPath, /records\.dat\.bak\.\d{8}T\d{9}Z\.[0-9a-f]{12}$/);
  assert.equal(files.some(name => name.endsWith('.tmp')), false);
});

test('safeFileWriter no sobrescribe cambios externos', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'record-editor-conflict-'));
  const file = join(folder, 'records.dat');
  await writeFile(file, 'CAMBIO EXTERNO');
  await assert.rejects(
    safeReplaceFile(file, Buffer.from('NUEVO'), Buffer.from('VERSION ABIERTA')),
    /cambió en disco/
  );
  assert.equal((await readFile(file)).toString(), 'CAMBIO EXTERNO');
  assert.deepEqual(await readdir(folder), ['records.dat']);
});
