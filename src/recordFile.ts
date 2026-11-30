import { Buffer } from 'node:buffer';
import { open as openFile } from 'node:fs/promises';

export interface RecordLayout {
  recordLength: number;
  delimiterLength: number;
}

/**
 * Acceso binario y paginado a ficheros de registros de longitud fija.
 * No interpreta campos COBOL: esa responsabilidad queda en recordDecoder.
 */
export async function detectRecordLayout(filePath: string, copybookRecordLength: number): Promise<RecordLayout> {
  const handle = await openFile(filePath, 'r');
  try {
    const sample = Buffer.alloc(Math.min(1024 * 1024, Math.max(64 * 1024, copybookRecordLength + 2)));
    const result = await handle.read(sample, 0, sample.length, 0);
    const bytes = sample.subarray(0, result.bytesRead);
    const firstLf = bytes.indexOf(0x0a);
    if (firstLf > 0) {
      const delimiterLength = bytes[firstLf - 1] === 0x0d ? 2 : 1;
      const firstRecordLength = firstLf - (delimiterLength - 1);
      const secondStart = firstLf + 1;
      const secondLf = bytes.indexOf(0x0a, secondStart);
      if (secondLf > secondStart) {
        const secondRecordLength = secondLf - secondStart - (bytes[secondLf - 1] === 0x0d ? 1 : 0);
        if (firstRecordLength === secondRecordLength && firstRecordLength > 0) return { recordLength: firstRecordLength, delimiterLength };
      }
    }
    return { recordLength: copybookRecordLength, delimiterLength: 0 };
  } finally {
    await handle.close();
  }
}

export async function detectRecordDelimiter(filePath: string, recordLength: number): Promise<number> {
  const handle = await openFile(filePath, 'r');
  try {
    const sample = Buffer.alloc(recordLength + 2);
    const result = await handle.read(sample, 0, sample.length, 0);
    if (result.bytesRead > recordLength && sample[recordLength] === 0x0a) return 1;
    if (result.bytesRead > recordLength + 1 && sample[recordLength] === 0x0d && sample[recordLength + 1] === 0x0a) return 2;
    return 0;
  } finally {
    await handle.close();
  }
}

export async function readRecordPage(filePath: string, recordLength: number, start: number, count: number): Promise<Uint8Array[]> {
  const delimiterLength = await detectRecordDelimiter(filePath, recordLength);
  const stride = recordLength + delimiterLength;
  const handle = await openFile(filePath, 'r');
  try {
    const buffer = Buffer.alloc(stride * count);
    const result = await handle.read(buffer, 0, buffer.length, start * stride);
    const records: Uint8Array[] = [];
    for (let offset = 0; offset + recordLength <= result.bytesRead; offset += stride) records.push(Buffer.from(buffer.subarray(offset, offset + recordLength)));
    return records;
  } finally {
    await handle.close();
  }
}

export async function readRecordIndexes(filePath: string, recordLength: number, indexes: number[]): Promise<Uint8Array[]> {
  const delimiterLength = await detectRecordDelimiter(filePath, recordLength);
  const stride = recordLength + delimiterLength;
  const handle = await openFile(filePath, 'r');
  try {
    const records: Uint8Array[] = [];
    for (const index of indexes) {
      const buffer = Buffer.alloc(recordLength);
      const result = await handle.read(buffer, 0, recordLength, index * stride);
      if (result.bytesRead >= recordLength) records.push(Buffer.from(buffer));
    }
    return records;
  } finally {
    await handle.close();
  }
}
