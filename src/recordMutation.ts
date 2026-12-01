import { Buffer } from 'node:buffer';
import { CopybookField } from './copybookParser';
import { DataEncoding } from './dataEncoding';
import { decodeRecord, encodeRecord, replaceRecord, splitRecords } from './recordDecoder';

export interface RecordChange {
  row: number;
  values: string[];
  isNew?: boolean;
}

export interface RecordMutationResult {
  bytes: Buffer;
  addedRecords: number;
}

interface ValueLayout {
  index: number;
  name: string;
  start: number;
  end: number;
}

function valueLayouts(fields: CopybookField[]): ValueLayout[] {
  const layouts: ValueLayout[] = [];
  let index = 0;
  for (const field of fields) {
    const length = Math.max(1, Math.floor(field.length / field.occurs));
    for (let occurrence = 0; occurrence < field.occurs; occurrence++, index++) {
      const start = field.start + occurrence * length;
      layouts.push({ index, name: field.occurs > 1 ? `${field.name}[${occurrence + 1}]` : field.name, start, end: start + length });
    }
  }
  return layouts;
}

function overlaps(left: ValueLayout, right: ValueLayout): boolean {
  return left.start < right.end && right.start < left.end;
}

function assertNoOverlappingSelections(layouts: ValueLayout[], selected: ReadonlySet<number>): void {
  const active = layouts.filter(layout => selected.has(layout.index));
  for (let left = 0; left < active.length; left++) {
    for (let right = left + 1; right < active.length; right++) {
      if (overlaps(active[left], active[right])) {
        throw new Error(`REDEFINES en conflicto: ${active[left].name} y ${active[right].name} comparten las posiciones ${Math.max(active[left].start, active[right].start) + 1}-${Math.min(active[left].end, active[right].end)}.`);
      }
    }
  }
}

/** Determina qué representación de cada rango puede escribirse sin pisar otra. */
export function writableValueIndexes(record: Uint8Array | undefined, fields: CopybookField[], values: string[], encoding: DataEncoding): ReadonlySet<number> {
  const layouts = valueLayouts(fields);
  const selected = new Set<number>();

  if (record) {
    const originalValues = decodeRecord(record, fields, encoding).map(value => value.value);
    values.forEach((value, index) => {
      if (String(value ?? '') !== String(originalValues[index] ?? '')) selected.add(index);
    });
    assertNoOverlappingSelections(layouts, selected);
    return selected;
  }

  const overlapping = new Set<number>();
  for (let left = 0; left < layouts.length; left++) {
    for (let right = left + 1; right < layouts.length; right++) {
      if (overlaps(layouts[left], layouts[right])) {
        overlapping.add(left);
        overlapping.add(right);
      }
    }
  }
  layouts.forEach(layout => { if (!overlapping.has(layout.index)) selected.add(layout.index); });
  for (const layout of layouts) {
    if (overlapping.has(layout.index) && String(values[layout.index] ?? '').trim()) selected.add(layout.index);
  }
  assertNoOverlappingSelections(layouts, selected);
  for (const layout of layouts) {
    if (!overlapping.has(layout.index) || selected.has(layout.index)) continue;
    const conflictsWithSelected = layouts.some(other => selected.has(other.index) && overlaps(layout, other));
    if (!conflictsWithSelected) selected.add(layout.index);
  }
  return selected;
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
    const writable = writableValueIndexes(current[change.row], fields, change.values, encoding);
    const edited = encodeRecord(current[change.row], fields, change.values, encoding, writable);
    output = Buffer.from(replaceRecord(output, recordLength, change.row, edited));
  }

  const separator = delimiterLength === 2 ? Buffer.from([0x0d, 0x0a]) : delimiterLength === 1 ? Buffer.from([0x0a]) : Buffer.alloc(0);
  const additions = changes
    .filter(change => change.isNew)
    .map(change => {
      const writable = writableValueIndexes(undefined, fields, change.values, encoding);
      return Buffer.concat([Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, change.values, encoding, writable)), separator]);
    });

  return { bytes: additions.length ? Buffer.concat([output, ...additions]) : output, addedRecords: additions.length };
}
