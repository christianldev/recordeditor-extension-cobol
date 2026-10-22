export type CobolUsage = 'DISPLAY' | 'COMP' | 'COMP-3' | 'BINARY';

export interface CopybookField {
  name: string;
  level: number;
  start: number;
  /** Longitud física en bytes/posiciones del registro. */
  length: number;
  /** Longitud lógica descrita por la cláusula PIC. */
  logicalLength: number;
  picture?: string;
  usage: CobolUsage;
  occurs: number;
  redefines?: string;
  filler: boolean;
  sourceLine: number;
}

interface CopybookNode {
  name: string;
  level: number;
  sourceLine: number;
  picture?: string;
  usage: CobolUsage;
  occurs: number;
  redefines?: string;
  filler: boolean;
  children: CopybookNode[];
}

interface FieldSize {
  physical: number;
  logical: number;
}

/** Convierte un copybook COBOL en campos elementales con posiciones de registro. */
export function parseCopybook(text: string): CopybookField[] {
  const roots = parseNodes(text);
  const fields: CopybookField[] = [];
  const starts = new Map<string, number>();
  let offset = 0;

  for (const node of roots) {
    const result = layoutNode(node, offset, fields, starts);
    offset += result.physical;
  }
  return fields;
}

function parseNodes(text: string): CopybookNode[] {
  const roots: CopybookNode[] = [];
  const stack: CopybookNode[] = [];

  text.split(/\r?\n/).forEach((rawLine, index) => {
    let line = stripComment(rawLine)
      .replace(/^\s*\d{6}(?=\s)/, '')
      .replace(/^\s*[A-Z]\d{5}(?=\s+\d{1,2}\s)/i, '');
    if (line.trimStart().startsWith('*')) return;
    const match = line.match(/^\s*(\d{1,2})\s+([A-Z0-9-]+)(.*)$/i);
    if (!match) return;

    const level = Number(match[1]);
    const name = match[2].toUpperCase();
    const clauses = match[3].trim();
    const pictureMatch = clauses.match(/\bPIC(?:TURE)?\s+([A-Z0-9()VNSZ+\-.,$]+)/i);
    const usageMatch = clauses.match(/\b(?:USAGE\s+IS\s+)?(COMP-3|COMP|BINARY|DISPLAY)\b/i);
    const occursMatch = clauses.match(/\bOCCURS\s+(\d+)(?:\s+TO\s+(\d+))?/i);
    const redefinesMatch = clauses.match(/\bREDEFINES\s+([A-Z0-9-]+)/i);

    const node: CopybookNode = {
      name,
      level,
      sourceLine: index + 1,
      picture: pictureMatch?.[1]?.replace(/\.$/, '').toUpperCase(),
      usage: normalizeUsage(usageMatch?.[1]),
      occurs: occursMatch ? Number(occursMatch[2] ?? occursMatch[1]) : 1,
      redefines: redefinesMatch?.[1]?.toUpperCase(),
      filler: name === 'FILLER',
      children: []
    };

    while (stack.length && level <= stack[stack.length - 1].level) stack.pop();
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  });
  return roots;
}

function layoutNode(node: CopybookNode, requestedStart: number, fields: CopybookField[], starts: Map<string, number>): FieldSize {
  const start = node.redefines ? (starts.get(node.redefines) ?? requestedStart) : requestedStart;
  const ownSize = node.picture ? pictureSize(node.picture, node.usage) : undefined;

  if (ownSize) {
    fields.push({
      name: node.name,
      level: node.level,
      start,
      length: ownSize.physical * node.occurs,
      logicalLength: ownSize.logical,
      picture: node.picture,
      usage: node.usage,
      occurs: node.occurs,
      redefines: node.redefines,
      filler: node.filler,
      sourceLine: node.sourceLine
    });
    starts.set(node.name, start);
    return { physical: ownSize.physical * node.occurs, logical: ownSize.logical * node.occurs };
  }

  let childOffset = start;
  let physical = 0;
  let logical = 0;
  for (const child of node.children) {
    const childSize = layoutNode(child, childOffset, fields, starts);
    if (child.redefines) {
      physical = Math.max(physical, childSize.physical);
      logical = Math.max(logical, childSize.logical);
    } else {
      childOffset += childSize.physical;
      physical += childSize.physical;
      logical += childSize.logical;
    }
  }
  physical *= node.occurs;
  logical *= node.occurs;
  starts.set(node.name, start);
  return { physical, logical };
}

function pictureSize(picture: string, usage: CobolUsage): FieldSize | undefined {
  const normalized = picture.replace(/\s+/g, '').toUpperCase();
  let logical = 0;
  let hasAlpha = false;
  let hasNumeric = false;

  for (const match of normalized.matchAll(/([A-Z0-9])(?:\((\d+)\))?/g)) {
    const symbol = match[1];
    const count = Number(match[2] ?? 1);
    if (symbol === 'S' || symbol === 'V') continue;
    if (symbol === 'X' || symbol === 'A' || symbol === 'N') hasAlpha = true;
    if (symbol === '9' || symbol === 'Z' || symbol === '*' || symbol === 'C' || symbol === 'D') hasNumeric = true;
    logical += count;
  }

  if (!logical) return undefined;
  if (usage === 'COMP-3' && hasNumeric) return { logical, physical: Math.ceil((logical + 1) / 2) };
  if ((usage === 'COMP' || usage === 'BINARY') && hasNumeric) {
    return { logical, physical: logical <= 4 ? 2 : logical <= 9 ? 4 : 8 };
  }
  return { logical, physical: hasAlpha || hasNumeric ? logical : 1 };
}

function normalizeUsage(value?: string): CobolUsage {
  const usage = value?.toUpperCase();
  if (usage === 'COMP-3') return 'COMP-3';
  if (usage === 'COMP' || usage === 'BINARY') return usage;
  return 'DISPLAY';
}

function stripComment(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('*') || trimmed.startsWith('/')) return '';
  return line.replace(/\*>.*$/, '');
}
