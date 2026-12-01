import { CopybookField } from './copybookParser';
import { DataEncoding, decodeText, encodeText } from './dataEncoding';

export interface DecodedValue {
  field: string;
  value: string;
  raw: string;
  usage: string;
}

export interface ValidationIssue {
  field: string;
  message: string;
  severity?: 'error' | 'warning';
}

export function validateRecordValues(fields: CopybookField[], values: string[], encoding: DataEncoding = 'windows1252', valueIndexes?: ReadonlySet<number>): ValidationIssue[] {
  if (encoding === 'binary') return [];
  const issues: ValidationIssue[] = [];
  let valueIndex = 0;
  for (const field of fields) {
    const occurrenceLength = Math.max(1, Math.floor(field.length / field.occurs));
    for (let occurrence = 0; occurrence < field.occurs; occurrence++) {
      const currentValueIndex = valueIndex++;
      const value = String(values[currentValueIndex] ?? '');
      if (valueIndexes && !valueIndexes.has(currentValueIndex)) continue;
      const fieldName = field.occurs > 1 ? `${field.name}[${occurrence + 1}]` : field.name;
      const numeric = isNumericPicture(field.picture);
      if (numeric) {
        const trimmed = value.trim();
        const numericInput = trimmed.replace(/[,$+\-\s]/g, '');
        if (trimmed && !/^\d+(?:\.\d+)?$/.test(numericInput)) {
          issues.push({ field: fieldName, message: 'contiene un valor numérico inválido' });
        } else if (trimmed) {
          const digits = trimmed.replace(/[^0-9]/g, '');
          if (digits.length > field.logicalLength) issues.push({ field: fieldName, message: `supera la longitud numérica ${field.logicalLength}` });
        }
      } else if (field.usage === 'DISPLAY' && value.length > occurrenceLength) {
        issues.push({ field: fieldName, message: `supera la longitud ${occurrenceLength}` });
      }
      if ((field.usage === 'COMP' || field.usage === 'BINARY' || field.usage === 'COMP-3') && value.trim()) {
        try { BigInt(value.replace('.', '').trim()); } catch { issues.push({ field: fieldName, message: `no se puede convertir a ${field.usage}` }); }
      }
      if (numeric && /(FECHA|DATE|FEC)/i.test(field.name) && value.trim() && /^\d{8}$/.test(value.trim()) && !validDate(value.trim())) {
        issues.push({ field: fieldName, message: 'contiene una fecha no válida' });
      }
    }
  }
  return issues;
}

export function decodeRecord(record: Uint8Array, fields: CopybookField[], encoding: DataEncoding = 'windows1252'): DecodedValue[] {
  const values: DecodedValue[] = [];
  for (const field of fields) {
    const occurrenceLength = Math.max(1, Math.floor(field.length / field.occurs));
    for (let occurrence = 0; occurrence < field.occurs; occurrence++) {
      const start = field.start + occurrence * occurrenceLength;
      const bytes = record.slice(start, start + occurrenceLength);
      const raw = decodeText(bytes, encoding);
      const value = decodeValue(bytes, field, encoding);
      values.push({
        field: field.occurs > 1 ? `${field.name}[${occurrence + 1}]` : field.name,
        value,
        raw,
        usage: field.usage
      });
    }
  }
  return values;
}

export function encodeRecord(record: Uint8Array, fields: CopybookField[], values: string[], encoding: DataEncoding = 'windows1252', valueIndexes?: ReadonlySet<number>): Uint8Array {
  const output = Buffer.from(record);
  let valueIndex = 0;
  for (const field of fields) {
    const occurrenceLength = Math.max(1, Math.floor(field.length / field.occurs));
    for (let occurrence = 0; occurrence < field.occurs; occurrence++) {
      const currentValueIndex = valueIndex++;
      if (valueIndexes && !valueIndexes.has(currentValueIndex)) continue;
      const value = values[currentValueIndex] ?? '';
      const encoded = encodeValue(value, field, occurrenceLength, encoding);
      output.set(encoded.slice(0, occurrenceLength), field.start + occurrence * occurrenceLength);
    }
  }
  return output;
}

function decodeValue(bytes: Uint8Array, field: CopybookField, encoding: DataEncoding): string {
  if (field.usage === 'COMP-3') return decodePackedDecimal(bytes, field.picture);
  if (field.usage === 'COMP' || field.usage === 'BINARY') return decodeBinaryInteger(bytes, field.picture);
  if (field.usage === 'COMP-1') return Buffer.from(bytes).readFloatBE(0).toString();
  if (field.usage === 'COMP-2') return Buffer.from(bytes).readDoubleBE(0).toString();

  let text = decodeText(bytes, encoding);
  if (encoding === 'binary') return text;
  if (field.signSeparate && text.length) {
    const sign = field.signSeparate === 'LEADING' ? text[0] : text[text.length - 1];
    text = (sign === '-' ? '-' : '') + (field.signSeparate === 'LEADING' ? text.slice(1) : text.slice(0, -1));
  }
  if (field.signEmbedded) text = decodeEmbeddedSign(text, field.signEmbedded);
  // Los PIC editados ya contienen separadores y simbolos en el fichero.
  if (isEditedNumericPicture(field.picture)) return text.trim();
  if (isNumericPicture(field.picture)) return formatDecimal(text.trim(), field.picture);
  return text.replace(/\s+$/g, '');
}

function encodeValue(value: string, field: CopybookField, length: number, encoding: DataEncoding): Uint8Array {
  if (field.usage === 'COMP-3') return encodePackedDecimal(value, field.picture, length);
  if (field.usage === 'COMP' || field.usage === 'BINARY') return encodeBinaryInteger(value, length);
  if (field.usage === 'COMP-1') { const output = Buffer.alloc(4); output.writeFloatBE(Number(value) || 0, 0); return output; }
  if (field.usage === 'COMP-2') { const output = Buffer.alloc(8); output.writeDoubleBE(Number(value) || 0, 0); return output; }
  if (encoding === 'binary') return Buffer.from(encodeText(value, encoding)).subarray(0, length);
  const isNumeric = isNumericPicture(field.picture);
  const edited = isEditedNumericPicture(field.picture);
  const normalized = isNumeric ? (edited ? value : value.replace(/[^0-9]/g, '')) : value;
  const dataLength = field.signSeparate && isNumeric ? length - 1 : length;
  const padded = isNumeric ? (edited ? normalized.padStart(dataLength, ' ') : normalized.padStart(dataLength, '0')) : value.padEnd(length, ' ');
  const sign = value.trim().startsWith('-') ? '-' : '+';
  let display = field.signSeparate && isNumeric ? (field.signSeparate === 'LEADING' ? sign + padded.slice(-dataLength) : padded.slice(-dataLength) + sign) : padded.slice(-length);
  if (field.signEmbedded && isNumeric) display = encodeEmbeddedSign(display, value.trim().startsWith('-'), field.signEmbedded);
  return Buffer.from(encodeText(display, encoding)).subarray(0, length);
}

function encodePackedDecimal(value: string, picture: string | undefined, length: number): Uint8Array {
  const negative = value.trim().startsWith('-');
  const digits = value.replace(/[^0-9]/g, '').padStart(Math.max(1, decimalDigitsOf(picture)), '0');
  const nibbles = digits.split('').map(Number);
  if (nibbles.length % 2 === 0) nibbles.unshift(0);
  nibbles.push(negative ? 0x0d : 0x0c);
  const output = Buffer.alloc(length, 0);
  let byte = 0;
  for (let i = 0; i < nibbles.length && byte < length; i += 2) output[byte++] = (nibbles[i] << 4) | nibbles[i + 1];
  return output;
}

function encodeBinaryInteger(value: string, length: number): Uint8Array {
  const negative = value.trim().startsWith('-');
  const digits = value.replace(/[^0-9]/g, '') || '0';
  let number = BigInt(`${negative ? '-' : ''}${digits}`);
  const bits = BigInt(length * 8);
  if (number < 0) number += 1n << bits;
  const output = Buffer.alloc(length);
  for (let index = length - 1; index >= 0; index--) { output[index] = Number(number & 0xffn); number >>= 8n; }
  return output;
}

function decodePackedDecimal(bytes: Uint8Array, picture?: string): string {
  const nibbles: number[] = [];
  for (const byte of bytes) nibbles.push(byte >> 4, byte & 0x0f);
  const signNibble = nibbles.pop();
  const negative = signNibble === 0x0d;
  const digits = nibbles.map(nibble => nibble.toString(16)).join('').replace(/^0+(?=\d)/, '');
  const result = formatDecimal(digits, picture);
  return negative && result !== '0' ? `-${result}` : result;
}

function decodeBinaryInteger(bytes: Uint8Array, picture?: string): string {
  if (!bytes.length) return '';
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  const bits = BigInt(bytes.length * 8);
  if (isSignedPicture(picture) && (value & (1n << (bits - 1n))) !== 0n) value -= 1n << bits;
  return formatDecimal(value.toString(), picture);
}

function formatDecimal(value: string, picture?: string): string {
  if (!value) return '';
  const decimalPlaces = decimalPlacesOf(picture);
  if (!decimalPlaces) return value;
  const negative = value.startsWith('-');
  const digits = value.replace(/^-/, '').padStart(decimalPlaces + 1, '0');
  const split = digits.length - decimalPlaces;
  return `${negative ? '-' : ''}${digits.slice(0, split)}.${digits.slice(split)}`;
}

function decimalPlacesOf(picture?: string): number {
  if (!picture) return 0;
  const implied = picture.replace(/\s+/g, '').toUpperCase().match(/V(.+)$/)?.[1];
  if (!implied) return 0;
  let total = 0;
  for (const match of implied.matchAll(/[9Z*](?:\((\d+)\))?/g)) total += Number(match[1] ?? 1);
  return total;
}

function decimalDigitsOf(picture?: string): number { return pictureSizeDigits(picture); }

function pictureSizeDigits(picture?: string): number {
  if (!picture) return 0;
  let total = 0;
  for (const match of picture.toUpperCase().matchAll(/9(?:\((\d+)\))?/g)) total += Number(match[1] ?? 1);
  return total;
}

function isNumericPicture(picture?: string): boolean {
  return !!picture && /^[S9ZV*(),.+\-\d]+$/i.test(picture.replace(/\s+/g, ''));
}

function isSignedPicture(picture?: string): boolean {
  return !!picture && /^\s*S/i.test(picture);
}

function isEditedNumericPicture(picture?: string): boolean {
  if (!picture) return false;
  const normalized = picture.replace(/\s+/g, '').toUpperCase();
  return /[Z*+\-,$.]|CR|DB/.test(normalized);
}

const POSITIVE_OVERPUNCH = '{ABCDEFGHI';
const NEGATIVE_OVERPUNCH = '}JKLMNOPQR';

function decodeEmbeddedSign(value: string, position: 'LEADING' | 'TRAILING'): string {
  if (!value) return value;
  const index = position === 'LEADING' ? 0 : value.length - 1;
  const char = value[index];
  const positive = POSITIVE_OVERPUNCH.indexOf(char);
  const negative = NEGATIVE_OVERPUNCH.indexOf(char);
  if (positive < 0 && negative < 0) return value;
  const expanded = value.slice(0, index) + String(positive >= 0 ? positive : negative) + value.slice(index + 1);
  return negative >= 0 ? `-${expanded}` : expanded;
}

function encodeEmbeddedSign(value: string, negative: boolean, position: 'LEADING' | 'TRAILING'): string {
  if (!value) return value;
  const index = position === 'LEADING' ? 0 : value.length - 1;
  const digit = Number(value[index]);
  if (!Number.isInteger(digit) || digit < 0 || digit > 9) return value;
  const replacement = (negative ? NEGATIVE_OVERPUNCH : POSITIVE_OVERPUNCH)[digit];
  return value.slice(0, index) + replacement + value.slice(index + 1);
}

function validDate(value: string): boolean {
  const candidates = [[Number(value.slice(0, 4)), Number(value.slice(4, 6)), Number(value.slice(6, 8))], [Number(value.slice(4, 8)), Number(value.slice(2, 4)), Number(value.slice(0, 2))]];
  return candidates.some(([year, month, day]) => year >= 1900 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(year, month, 0).getDate());
}

export function splitRecords(bytes: Uint8Array, recordLength: number, maxRecords: number): Uint8Array[] {
  const data = Buffer.from(bytes);
  const delimited = hasRecordDelimiterAtBoundary(data, recordLength);
  // Los ficheros binarios pueden contener 0x0A dentro de un campo. Si el
  // tamaño encaja con el layout, la longitud del copybook tiene prioridad.
  if (recordLength > 0 && !delimited && data.length % recordLength === 0) {
    const result: Uint8Array[] = [];
    for (let offset = 0; offset + recordLength <= data.length && result.length < maxRecords; offset += recordLength) {
      result.push(data.subarray(offset, offset + recordLength));
    }
    return result;
  }

  if (data.includes(0x0a)) {
    const lines = data.toString('latin1').split(/\r?\n/).filter(Boolean);
    if (lines.length && lines.every(line => line.length === recordLength)) {
      return lines.slice(0, maxRecords).map(line => Buffer.from(line, 'latin1'));
    }
  }

  if (data.includes(0x0a)) {
    return data.toString('latin1').split(/\r?\n/).filter(Boolean).slice(0, maxRecords).map(line => Buffer.from(line, 'latin1'));
  }
  const result: Uint8Array[] = [];
  for (let offset = 0; offset + recordLength <= data.length && result.length < maxRecords; offset += recordLength) {
    result.push(data.subarray(offset, offset + recordLength));
  }
  return result;
}

/** Sustituye un registro sin reconstruir ni desplazar el resto del fichero. */
export function replaceRecord(bytes: Uint8Array, recordLength: number, index: number, replacement: Uint8Array): Uint8Array {
  const data = Buffer.from(bytes);
  if (recordLength > 0 && !hasRecordDelimiterAtBoundary(data, recordLength) && data.length % recordLength === 0) {
    const start = index * recordLength;
    if (start < 0 || start + recordLength > data.length) throw new Error('Registro fuera de rango.');
    data.set(Buffer.from(replacement).subarray(0, recordLength), start);
    return data;
  }

  let current = 0;
  let start = 0;
  for (let offset = 0; offset <= data.length; offset++) {
    if (offset === data.length || data[offset] === 0x0a) {
      const end = offset > start && data[offset - 1] === 0x0d ? offset - 1 : offset;
      if (current === index) {
        const originalLength = end - start;
        if (replacement.length !== originalLength) throw new Error('El registro editado cambia de longitud.');
        data.set(replacement, start);
        return data;
      }
      current++;
      start = offset + 1;
    }
  }
  throw new Error('Registro fuera de rango.');
}

function hasRecordDelimiterAtBoundary(data: Buffer, recordLength: number): boolean {
  if (recordLength <= 0 || data.length <= recordLength) return false;
  return data[recordLength] === 0x0a || (data[recordLength] === 0x0d && data[recordLength + 1] === 0x0a);
}
