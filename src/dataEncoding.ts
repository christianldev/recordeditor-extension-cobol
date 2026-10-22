import { Buffer } from 'node:buffer';

export type DataEncoding = 'utf8' | 'windows1252' | 'ascii' | 'ebcdic-cp037' | 'binary';

const WINDOWS_1252: Record<number, string> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ',
  0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ'
};

const EBCDIC_037: Record<number, string> = {
  0x15: '\n', 0x25: '\n', 0x40: ' ', 0x4a: '¢', 0x4b: '.', 0x4c: '<', 0x4d: '(', 0x4e: '+', 0x4f: '|',
  0x50: '&', 0x5a: '!', 0x5b: '$', 0x5c: '*', 0x5d: ')', 0x5e: ';', 0x60: '-', 0x61: '/', 0x6b: ',', 0x6c: '%', 0x6d: '_', 0x6e: '>', 0x6f: '?',
  0x79: '`', 0x7a: ':', 0x7b: '#', 0x7c: '@', 0x7d: "'", 0x7e: '=', 0x7f: '"', 0x81: 'a', 0x82: 'b', 0x83: 'c', 0x84: 'd', 0x85: 'e', 0x86: 'f', 0x87: 'g', 0x88: 'h', 0x89: 'i',
  0x91: 'j', 0x92: 'k', 0x93: 'l', 0x94: 'm', 0x95: 'n', 0x96: 'o', 0x97: 'p', 0x98: 'q', 0x99: 'r', 0xa2: 's', 0xa3: 't', 0xa4: 'u', 0xa5: 'v', 0xa6: 'w', 0xa7: 'x', 0xa8: 'y', 0xa9: 'z',
  0xc0: '{', 0xc1: 'A', 0xc2: 'B', 0xc3: 'C', 0xc4: 'D', 0xc5: 'E', 0xc6: 'F', 0xc7: 'G', 0xc8: 'H', 0xc9: 'I', 0xd0: '}', 0xd1: 'J', 0xd2: 'K', 0xd3: 'L', 0xd4: 'M', 0xd5: 'N', 0xd6: 'O', 0xd7: 'P', 0xd8: 'Q', 0xd9: 'R',
  0xe0: '\\', 0xe2: 'S', 0xe3: 'T', 0xe4: 'U', 0xe5: 'V', 0xe6: 'W', 0xe7: 'X', 0xe8: 'Y', 0xe9: 'Z', 0xf0: '0', 0xf1: '1', 0xf2: '2', 0xf3: '3', 0xf4: '4', 0xf5: '5', 0xf6: '6', 0xf7: '7', 0xf8: '8', 0xf9: '9'
};

const EBCDIC_ENCODE = new Map(Object.entries(EBCDIC_037).map(([byte, value]) => [value, Number(byte)]));
const WINDOWS_ENCODE = new Map(Object.entries(WINDOWS_1252).map(([byte, value]) => [value, Number(byte)]));

export function normalizeDataEncoding(value: string | undefined): DataEncoding {
  return value === 'utf8' || value === 'windows1252' || value === 'ascii' || value === 'ebcdic-cp037' || value === 'binary' ? value : 'windows1252';
}

export function decodeText(bytes: Uint8Array, encoding: DataEncoding): string {
  if (encoding === 'binary') return Buffer.from(bytes).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim();
  if (encoding === 'utf8') return Buffer.from(bytes).toString('utf8');
  if (encoding === 'ascii') return Array.from(bytes, byte => byte <= 0x7f ? String.fromCharCode(byte) : '�').join('');
  if (encoding === 'windows1252') return Array.from(bytes, byte => WINDOWS_1252[byte] ?? String.fromCharCode(byte)).join('');
  return Array.from(bytes, byte => EBCDIC_037[byte] ?? '�').join('');
}

export function encodeText(value: string, encoding: DataEncoding): Buffer {
  if (encoding === 'binary') return Buffer.from(value.replace(/[^0-9a-f]/gi, ''), 'hex');
  if (encoding === 'utf8') return Buffer.from(value, 'utf8');
  if (encoding === 'ascii') return Buffer.from(Array.from(value, char => char.charCodeAt(0) <= 0x7f ? char.charCodeAt(0) : 0x3f));
  if (encoding === 'windows1252') return Buffer.from(Array.from(value, char => WINDOWS_ENCODE.get(char) ?? (char.charCodeAt(0) <= 0xff ? char.charCodeAt(0) : 0x3f)));
  return Buffer.from(Array.from(value, char => EBCDIC_ENCODE.get(char) ?? 0x6f));
}
