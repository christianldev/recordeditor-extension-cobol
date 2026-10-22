export type CobolUsage = 'DISPLAY' | 'COMP' | 'COMP-1' | 'COMP-2' | 'COMP-3' | 'BINARY';

export interface CobolCondition {
  name: string;
  values: string[];
  sourceLine: number;
}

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
  signSeparate?: 'LEADING' | 'TRAILING';
  value?: string;
  conditions?: CobolCondition[];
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
  signSeparate?: 'LEADING' | 'TRAILING';
  value?: string;
  conditions: CobolCondition[];
  children: CopybookNode[];
}

interface FieldSize {
  physical: number;
  logical: number;
}

export interface CopybookParseOptions {
  /** Resuelve el nombre usado por COPY y devuelve el contenido del copybook incluido. */
  copyResolver?: (copyName: string) => string | undefined;
  maxCopyDepth?: number;
}

/** Convierte un copybook COBOL en campos elementales con posiciones de registro. */
export function parseCopybook(text: string, options: CopybookParseOptions = {}): CopybookField[] {
  const roots = parseNodes(expandCopyStatements(text, options.copyResolver, options.maxCopyDepth ?? 12));
  const fields: CopybookField[] = [];
  const starts = new Map<string, number>();
  let offset = 0;

  for (const node of roots) {
    const result = layoutNode(node, offset, fields, starts);
    offset += result.physical;
  }
  return fields;
}

function expandCopyStatements(text: string, resolver?: (copyName: string) => string | undefined, depth = 12): string {
  if (!resolver || depth <= 0) return text;
  return text.replace(/^\s*COPY\s+([A-Z0-9_.-]+)(?:\s+REPLACING[\s\S]*?)?\.\s*$/gim, (statement, copyName: string) => {
    const included = resolver(copyName.replace(/[.'"]/g, ''));
    return included === undefined ? statement : expandCopyStatements(included, resolver, depth - 1);
  });
}

function parseNodes(text: string): CopybookNode[] {
  const roots: CopybookNode[] = [];
  const stack: CopybookNode[] = [];

  text.split(/\r?\n/).forEach((rawLine, index) => {
    let line = normalizeFixedFormatLine(rawLine)
      .replace(/^\s*\d{6}(?=\s)/, '')
      .replace(/^\s*[A-Z]\d{5}(?=\s+\d{1,2}\s)/i, '');
    if (line.trimStart().startsWith('*')) return;
    const match = line.match(/^\s*(\d{1,2})\s+([A-Z0-9-]+)(.*)$/i);
    if (!match) return;

    const level = Number(match[1]);
    const name = match[2].toUpperCase();
    const clauses = match[3].trim();
    const pictureMatch = clauses.match(/\bPIC(?:TURE)?\s+([A-Z0-9()VNSZ+\-.,$]+)/i);
    const usageMatch = clauses.match(/\b(?:USAGE\s+IS\s+)?(COMP-3|COMP-2|COMP-1|COMP|BINARY|DISPLAY)\b/i);
    const occursMatch = clauses.match(/\bOCCURS\s+(\d+)(?:\s+TO\s+(\d+))?/i);
    const redefinesMatch = clauses.match(/\bREDEFINES\s+([A-Z0-9-]+)/i);

    const signSeparateMatch = clauses.match(/\bSIGN\s+(?:IS\s+)?(LEADING|TRAILING)\s+SEPARATE\b/i);
    const valueMatch = clauses.match(/\bVALUE\s+(?:IS\s+)?(.+?)(?:\.|$)/i);

    if (level === 88) {
      const owner = stack[stack.length - 1];
      if (owner) owner.conditions.push({ name, values: parseValueClause(valueMatch?.[1]), sourceLine: index + 1 });
      return;
    }

    const node: CopybookNode = {
      name,
      level,
      sourceLine: index + 1,
      picture: pictureMatch?.[1]?.replace(/\.$/, '').toUpperCase(),
      usage: normalizeUsage(usageMatch?.[1]),
      occurs: occursMatch ? Number(occursMatch[2] ?? occursMatch[1]) : 1,
      redefines: redefinesMatch?.[1]?.toUpperCase(),
      filler: name === 'FILLER',
      signSeparate: signSeparateMatch?.[1]?.toUpperCase() as 'LEADING' | 'TRAILING' | undefined,
      value: valueMatch?.[1]?.trim(),
      conditions: [],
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
  const ownSize = node.picture ? pictureSize(node.picture, node.usage, node.signSeparate) : undefined;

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
      sourceLine: node.sourceLine,
      signSeparate: node.signSeparate,
      value: node.value,
      conditions: node.conditions.length ? node.conditions : undefined
    });
    starts.set(node.name, start);
    return { physical: ownSize.physical * node.occurs, logical: ownSize.logical * node.occurs };
  }

  const firstChildField = fields.length;
  let childOffset = start;
  let physical = 0;
  let logical = 0;
  for (const child of node.children) {
    const childSize = layoutNode(child, childOffset, fields, starts);
    if (child.redefines) {
      const redefineStart = starts.get(child.redefines) ?? childOffset;
      physical = Math.max(physical, redefineStart - start + childSize.physical);
      logical = Math.max(logical, redefineStart - start + childSize.logical);
    } else {
      childOffset += childSize.physical;
      physical += childSize.physical;
      logical += childSize.logical;
    }
  }
  if (node.occurs > 1 && physical > 0 && fields.length > firstChildField) {
    const template = fields.slice(firstChildField).map(field => ({ ...field }));
    for (let occurrence = 1; occurrence <= node.occurs; occurrence++) {
      const delta = physical * (occurrence - 1);
      if (occurrence === 1) {
        for (let index = firstChildField; index < fields.length; index++) fields[index].name = `${node.name}[1].${fields[index].name}`;
      } else {
        fields.push(...template.map(field => ({ ...field, name: `${node.name}[${occurrence}].${field.name}`, start: field.start + delta })));
      }
    }
  }
  physical *= node.occurs;
  logical *= node.occurs;
  starts.set(node.name, start);
  return { physical, logical };
}

function pictureSize(picture: string, usage: CobolUsage, signSeparate?: 'LEADING' | 'TRAILING'): FieldSize | undefined {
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
  if (usage === 'COMP-1') return { logical, physical: 4 };
  if (usage === 'COMP-2') return { logical, physical: 8 };
  if (usage === 'COMP-3' && hasNumeric) return { logical, physical: Math.ceil((logical + 1) / 2) };
  if ((usage === 'COMP' || usage === 'BINARY') && hasNumeric) {
    return { logical, physical: logical <= 4 ? 2 : logical <= 9 ? 4 : 8 };
  }
  return { logical, physical: hasAlpha || hasNumeric ? logical + (hasNumeric && signSeparate ? 1 : 0) : 1 };
}

function normalizeUsage(value?: string): CobolUsage {
  const usage = value?.toUpperCase();
  if (usage === 'COMP-3') return 'COMP-3';
  if (usage === 'COMP-1' || usage === 'COMP-2') return usage;
  if (usage === 'COMP' || usage === 'BINARY') return usage;
  return 'DISPLAY';
}

function normalizeFixedFormatLine(rawLine: string): string {
  if (/^\d{6}[ *\/-]/.test(rawLine)) return rawLine.slice(7, 72);
  return rawLine;
}

function parseValueClause(value?: string): string[] {
  if (!value) return [];
  return value.split(/\s+(?:THRU|THROUGH|ALSO)\s+|\s*,\s*/i).map(item => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

function stripComment(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('*') || trimmed.startsWith('/')) return '';
  return line.replace(/\*>.*$/, '');
}
