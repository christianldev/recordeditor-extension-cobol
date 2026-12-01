import { Buffer } from 'node:buffer';
import { CopybookField } from './copybookParser';
import { DataEncoding } from './dataEncoding';
import { encodeRecord, replaceRecord, splitRecords } from './recordDecoder';

export interface RecordChange {
  row: number;
  values: string[];
  isNew?: boolean;
}

export interface RecordMutationResult {
  bytes: Buffer;
  addedRecords: number;
}

/**
 * Aplica cambios de la grilla sobre una copia del fichero. No escribe en disco
 * ni depende de VS Code, para que la operación sea comprobable de forma aislada.
 */
export function applyRecordChanges(
  original: Uint8Array,
  fields: CopybookField[],
  recordLength: number,
  encoding: DataEncoding,
  delimiterLength: number,
  changes: RecordChange[]
): RecordMutationResult {
  const current = splitRecords(original, recordLength, Number.MAX_SAFE_INTEGER);
  let output = Buffer.from(original);

  for (const change of changes) {
    if (change.isNew) continue;
    if (!current[change.row]) throw new Error(`Registro ${change.row + 1} no encontrado.`);
    const edited = encodeRecord(current[change.row], fields, change.values, encoding);
    output = Buffer.from(replaceRecord(output, recordLength, change.row, edited));
  }

  const separator = delimiterLength === 2 ? Buffer.from([0x0d, 0x0a]) : delimiterLength === 1 ? Buffer.from([0x0a]) : Buffer.alloc(0);
  const additions = changes
    .filter(change => change.isNew)
    .map(change => Buffer.concat([Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, change.values, encoding)), separator]));

  return { bytes: additions.length ? Buffer.concat([output, ...additions]) : output, addedRecords: additions.length };
}
