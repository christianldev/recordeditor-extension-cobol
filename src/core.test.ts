import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeCopybookText } from './copybookLoader';
import { parseCopybook } from './copybookParser';
import { decodeRecord, encodeRecord } from './recordDecoder';
import { applyRecordChanges } from './recordMutation';
import { detectRecordLayout, readRecordPage } from './recordFile';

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
