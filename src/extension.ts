import * as vscode from 'vscode';
import { Buffer } from 'node:buffer';
import { basename, dirname, extname, join } from 'node:path';
import { open as openFile, stat as statFile } from 'node:fs/promises';
import { parseCopybook } from './copybookParser';
import { decodeCopybookText, parseCopybookWithCopies } from './copybookLoader';
import { decodeRecord, encodeRecord, splitRecords, validateRecordValues } from './recordDecoder';
import { applyRecordChanges, RecordChange, writableValueIndexes } from './recordMutation';
import { DataEncoding, encodeText, normalizeDataEncoding } from './dataEncoding';
import { generateFromOracle, manageOracleProfiles } from './oracleGenerator';
import { detectRecordDelimiter, detectRecordLayout, readRecordIndexes, readRecordPage } from './recordFile';
import { escapeHtml } from './webviewHtml';
import { isSidebarMessage } from './webviewProtocol';
import { renderSidebarHtml } from './sidebarHtml';
import { renderCreateFilePanelHtml } from './createFilePanelHtml';
import { renderStructuredPanelV4, StructuredCell } from './structuredEditorPanel';
import { safeReplaceFile } from './safeFileWriter';
import { associationKey, copybookMatchScore, isExactCopybookMatch, resolveStoredCopybookPath, storedCopybookPath } from './copybookAssociation';

type ProblemSeverity = 'error' | 'warning';
interface RecordProblem { row: number; field: string; fieldIndex: number; message: string; severity: ProblemSeverity; }
interface ProblemLocation { dataUri: string; copybookUri: string; row: number; fieldIndex: number; }

let validationDiagnostics: vscode.DiagnosticCollection;
const problemsByFile = new Map<string, Map<string, RecordProblem>>();
const problemLocations = new Map<string, ProblemLocation>();
const temporaryFieldIndexes = new Map<string, Map<string, number[]>>();

class RecordEditorViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private dataUri?: vscode.Uri;
  private copybookUri?: vscode.Uri;

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.render(view.webview);
    view.webview.onDidReceiveMessage(async rawMessage => {
      if (!isSidebarMessage(rawMessage)) return;
      const message = rawMessage;
      if (message.command === 'selectData') await this.selectData();
      if (message.command === 'selectCopybook') await this.selectCopybook();
      if (message.command === 'openPreview') await this.openPreview();
      if (message.command === 'createFromCopybook') await this.createFromCopybook();
      if (message.command === 'generateOracle') await generateFromOracle(this.context);
      if (message.command === 'convertCsv') await convertCsvToCobol();
      if (message.command === 'clear') {
        this.dataUri = undefined;
        this.copybookUri = undefined;
        this.update();
      }
    });
  }

  private async selectData(): Promise<void> {
    const files = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Usar fichero de datos',
      title: 'Record Editor: seleccionar fichero de datos'
    });
    if (files?.[0]) {
      this.dataUri = files[0];
      this.copybookUri = await resolveCopybook(this.dataUri);
      this.update();
    }
  }

  private async selectCopybook(): Promise<void> {
    const files = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Usar copybook',
      title: 'Record Editor: seleccionar copybook',
      filters: {
        'Copybooks COBOL': ['cbl', 'cob', 'cpy', 'copybook'],
        'Todos los archivos': ['*']
      }
    });
    if (files?.[0]) {
      this.copybookUri = files[0];
      if (this.dataUri) await saveCopybookAssociation(this.dataUri, this.copybookUri);
      this.update();
    }
  }

  private async openPreview(): Promise<void> {
    if (!this.dataUri) {
      vscode.window.showWarningMessage('Selecciona primero el fichero de datos.');
      return;
    }
    this.copybookUri ??= await resolveCopybook(this.dataUri);
    if (!this.copybookUri) return;
    await saveCopybookAssociation(this.dataUri, this.copybookUri);
    await openStructuredPreviewForFiles(this.dataUri, this.copybookUri);
  }

  private async createFromCopybook(): Promise<void> {
    if (!this.copybookUri) {
      vscode.window.showWarningMessage('Selecciona primero el copybook para crear un fichero nuevo.');
      return;
    }
    await createFileFromCopybook(this.copybookUri);
  }

  private update(): void {
    if (this.view) this.view.webview.html = this.render(this.view.webview);
  }


  private render(webview: vscode.Webview): string {
    return renderSidebarHtml({
      dataPath: this.dataUri?.fsPath,
      copybookPath: this.copybookUri?.fsPath,
      cspSource: webview.cspSource
    });
  }
}

interface DiskSearchResult { row: number; values: string[]; }
interface RecordFilterRule { field: number; operator: string; value?: string; ignoreCase?: boolean; }
interface RecordSortCriterion { field: number; direction: number; }

export function activate(context: vscode.ExtensionContext): void {
  validationDiagnostics = vscode.languages.createDiagnosticCollection('record-editor');
  const sidebarProvider = new RecordEditorViewProvider(context);
  context.subscriptions.push(
    validationDiagnostics,
    vscode.window.registerWebviewViewProvider('recordEditor.sidebar', sidebarProvider),
    vscode.commands.registerCommand('recordEditor.openPreview', openPreview),
    vscode.commands.registerCommand('recordEditor.openStructuredPreview', openStructuredPreview),
    vscode.commands.registerCommand('recordEditor.selectDataEncoding', selectDataEncoding),
    vscode.commands.registerCommand('recordEditor.openProblemLocation', openProblemLocation),
    vscode.commands.registerCommand('recordEditor.associateCopybook', associateCopybook),
    vscode.commands.registerCommand('recordEditor.validateFile', validateFile),
    vscode.commands.registerCommand('recordEditor.scanCharacters', scanCharacters),
    vscode.commands.registerCommand('recordEditor.generateFromOracle', () => generateFromOracle(context)),
    vscode.commands.registerCommand('recordEditor.manageOracleProfiles', () => manageOracleProfiles(context)),
    vscode.commands.registerCommand('recordEditor.convertCsvToCobol', convertCsvToCobol),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, {
      provideCodeActions(_document, _range, context) {
        return context.diagnostics
          .filter(diagnostic => diagnostic.source === 'Record Editor' && typeof diagnostic.code === 'string')
          .map(diagnostic => {
            const location = problemLocations.get(`${_document.uri.toString()}|${diagnostic.code}`);
            if (!location) return undefined;
            const action = new vscode.CodeAction('Abrir campo en Record Editor', vscode.CodeActionKind.QuickFix);
            action.diagnostics = [diagnostic];
            action.command = { command: 'recordEditor.openProblemLocation', title: 'Abrir campo en Record Editor', arguments: [location] };
            return action;
          })
          .filter((action): action is vscode.CodeAction => !!action);
      }
    }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] })
  );
}

function currentDataEncoding(): DataEncoding {
  return normalizeDataEncoding(vscode.workspace.getConfiguration('recordEditor').get<string>('dataEncoding', 'windows1252'));
}

/** Turns the selection in the last active text editor into values for new rows.
 * A line selection is treated as one fixed-length record. A horizontal selection
 * only includes the copybook fields that overlap the selected byte range. */
function recordsFromEditorSelection(fields: ReturnType<typeof parseCopybook>, recordLength: number, encoding: DataEncoding): { values: string[]; selectedFields: number[] }[] {
  const editor = !vscode.window.activeTextEditor?.selection.isEmpty
    ? vscode.window.activeTextEditor
    : vscode.window.visibleTextEditors.find(candidate => !candidate.selection.isEmpty);
  if (!editor || editor.selection.isEmpty) throw new Error('Selecciona primero uno o varios registros en un editor de texto.');

  const selection = editor.selection;
  const lastLine = selection.end.line - (selection.end.character === 0 && selection.end.line > selection.start.line ? 1 : 0);
  if (lastLine < selection.start.line) throw new Error('La selección no contiene registros.');

  const selectionBytes = encodeText(editor.document.getText(selection).replace(/\r?\n/g, ''), encoding);
  const completeFixedRecords = selectionBytes.length >= recordLength && selectionBytes.length % recordLength === 0
    && selection.start.character % recordLength === 0 && selection.end.character % recordLength === 0;

  const wholeLines = selection.start.character === 0 && (
    selection.end.line > selection.start.line
      ? selection.end.character === 0 || selection.end.character >= editor.document.lineAt(selection.end.line).text.length
      : selection.end.character >= editor.document.lineAt(selection.start.line).text.length
  );
  const rangeStart = wholeLines ? 0 : selection.start.character;
  const rangeEnd = wholeLines ? recordLength : Math.max(rangeStart + 1, selection.end.character);
  const selectedFields: number[] = [];
  let valueIndex = 0;
  for (const field of fields) {
    const occurrenceLength = Math.max(1, Math.floor(field.length / field.occurs));
    for (let occurrence = 0; occurrence < field.occurs; occurrence++, valueIndex++) {
      const start = field.start + occurrence * occurrenceLength;
      const end = start + occurrenceLength;
      if (wholeLines || completeFixedRecords || (start < rangeEnd && end > rangeStart)) selectedFields.push(valueIndex);
    }
  }
  if (!selectedFields.length) throw new Error('La selección no coincide con ningún campo del copybook.');

  const blank = encodeText(' ', encoding)[0] ?? 0x20;
  const records: { values: string[]; selectedFields: number[] }[] = [];
  if (completeFixedRecords) {
    for (let offset = 0; offset < selectionBytes.length; offset += recordLength) {
      records.push({ values: decodeRecord(selectionBytes.subarray(offset, offset + recordLength), fields, encoding).map(value => value.value), selectedFields });
    }
    return records;
  }
  for (let line = selection.start.line; line <= lastLine; line++) {
    const text = editor.document.lineAt(line).text;
    if (!text.length) continue;
    const source = encodeText(text, encoding);
    const record = Buffer.alloc(recordLength, blank);
    source.copy(record, 0, 0, Math.min(source.length, recordLength));
    const values = decodeRecord(record, fields, encoding).map(value => value.value);
    records.push({ values, selectedFields });
  }
  if (!records.length) throw new Error('La selección no contiene líneas con datos.');
  return records;
}

async function selectDataEncoding(): Promise<void> {
  const options: Array<vscode.QuickPickItem & { value: DataEncoding }> = [
    { label: 'UTF-8', description: 'Archivos Unicode UTF-8', value: 'utf8' },
    { label: 'Windows-1252', description: 'ANSI occidental / archivos Windows', value: 'windows1252' },
    { label: 'ASCII', description: 'Solo caracteres ASCII de 7 bits', value: 'ascii' },
    { label: 'EBCDIC (IBM-037)', description: 'Mainframe COBOL, Latin-1 estadounidense', value: 'ebcdic-cp037' },
    { label: 'Binario / hexadecimal', description: 'Muestra los campos DISPLAY como bytes hexadecimales', value: 'binary' }
  ];
  const selected = await vscode.window.showQuickPick(options, { title: 'Codificacion de datos Record Editor', placeHolder: 'Selecciona como interpretar los campos DISPLAY' });
  if (!selected) return;
  const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await vscode.workspace.getConfiguration('recordEditor').update('dataEncoding', selected.value, target);
  vscode.window.showInformationMessage(`Codificacion seleccionada: ${selected.label}. Vuelve a abrir la vista interpretada.`);
}

async function associateCopybook(): Promise<void> {
  const dataUri = await selectFileUri('Selecciona el fichero de datos');
  if (!dataUri) return;
  const copybookUri = await chooseCopybook(dataUri);
  if (copybookUri) {
    vscode.window.showInformationMessage(`Copybook asociado: ${basename(copybookUri.fsPath)}`);
  }
}

async function resolveCopybook(dataUri: vscode.Uri): Promise<vscode.Uri | undefined> {
  const folder = vscode.workspace.getWorkspaceFolder(dataUri);
  const config = vscode.workspace.getConfiguration('recordEditor', dataUri);
  const associations = config.get<Record<string, string>>('copybookAssociations', {});
  const key = associationKey(dataUri.fsPath, folder?.uri.fsPath);
  const configured = associations[key];
  if (configured) {
    const configuredPath = resolveStoredCopybookPath(configured, folder?.uri.fsPath);
    try { await statFile(configuredPath); return vscode.Uri.file(configuredPath); }
    catch {
      const { [key]: _missing, ...remaining } = associations;
      await updateCopybookAssociations(config, dataUri, remaining);
      vscode.window.showWarningMessage(`La asociación guardada ya no existe: ${configured}`);
    }
  }
  return chooseCopybook(dataUri);
}

async function chooseCopybook(dataUri: vscode.Uri): Promise<vscode.Uri | undefined> {
  const candidates = await findCopybooks(dataUri);
  const exact = candidates.filter(candidate => isExactCopybookMatch(candidate.fsPath, dataUri.fsPath));
  if (exact.length === 1 || (exact.length > 1 && copybookMatchScore(exact[0].fsPath, dataUri.fsPath) > copybookMatchScore(exact[1].fsPath, dataUri.fsPath))) {
    await saveCopybookAssociation(dataUri, exact[0]);
    return exact[0];
  }

  const items = candidates.map(candidate => ({ label: basename(candidate.fsPath), description: candidate.fsPath, uri: candidate }));
  items.push({ label: '$(folder-opened) Seleccionar otro copybook...', description: 'Abrir selector de archivos', uri: vscode.Uri.parse('record-editor://select') });
  const selected = await vscode.window.showQuickPick(items, { placeHolder: `Selecciona el copybook para ${basename(dataUri.fsPath)}`, title: 'Asociar copybook' });
  if (!selected) return undefined;
  const copybookUri = selected.uri.scheme === 'record-editor' ? await manualCopybookSelection() : selected.uri;
  if (copybookUri) await saveCopybookAssociation(dataUri, copybookUri);
  return copybookUri;
}

async function findCopybooks(dataUri: vscode.Uri): Promise<vscode.Uri[]> {
  const exclude = '**/{node_modules,out,dist,.git}/**';
  const [knownCopybooks, extensionlessFiles] = await Promise.all([
    vscode.workspace.findFiles('**/*.{cbl,cob,cpy,copybook}', exclude),
    vscode.workspace.findFiles('**/*', exclude, 1000)
  ]);
  const files = [...new Map([...knownCopybooks, ...extensionlessFiles.filter(uri => !extname(uri.fsPath) && uri.fsPath.toLowerCase() !== dataUri.fsPath.toLowerCase())].map(uri => [uri.toString(), uri])).values()];
  return files.sort((left, right) => copybookMatchScore(right.fsPath, dataUri.fsPath) - copybookMatchScore(left.fsPath, dataUri.fsPath)).slice(0, 30);
}

async function manualCopybookSelection(): Promise<vscode.Uri | undefined> {
  const files = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Usar este copybook', title: 'Selecciona el COPYBOOK COBOL (puede no tener extensión)', filters: { 'Todos los archivos (incluye copybooks sin extensión)': ['*'], 'Copybooks con extensión': ['cbl', 'cob', 'cpy', 'copybook'] } });
  return files?.[0];
}

async function saveCopybookAssociation(dataUri: vscode.Uri, copybookUri: vscode.Uri): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(dataUri);
  const config = vscode.workspace.getConfiguration('recordEditor', dataUri);
  const associations = config.get<Record<string, string>>('copybookAssociations', {});
  const key = associationKey(dataUri.fsPath, folder?.uri.fsPath);
  const value = storedCopybookPath(copybookUri.fsPath, folder?.uri.fsPath);
  await updateCopybookAssociations(config, dataUri, { ...associations, [key]: value });
}

async function updateCopybookAssociations(config: vscode.WorkspaceConfiguration, dataUri: vscode.Uri, associations: Record<string, string>): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(dataUri);
  const target = folder && (vscode.workspace.workspaceFolders?.length ?? 0) > 1
    ? vscode.ConfigurationTarget.WorkspaceFolder
    : folder ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await config.update('copybookAssociations', associations, target);
}

async function openStructuredPreview(): Promise<void> {
  const dataUri = await selectFileUri('Selecciona el fichero de datos');
  if (!dataUri) return;
  const copybookUri = await resolveCopybook(dataUri);
  if (!copybookUri) return;
  await openStructuredPreviewForFiles(dataUri, copybookUri);
}

async function openProblemLocation(location: ProblemLocation): Promise<void> {
  await openStructuredPreviewForFiles(vscode.Uri.parse(location.dataUri), vscode.Uri.parse(location.copybookUri), location);
}

async function createFileFromCopybook(copybookUri: vscode.Uri): Promise<void> {
  const encoding = currentDataEncoding();
  const copybookText = decodeCopybookText(await vscode.workspace.fs.readFile(copybookUri));
  const fields = parseCopybookWithCopies(copybookUri.fsPath, copybookText);
  if (!fields.length) {
    vscode.window.showWarningMessage('No se encontraron campos utilizables en el copybook.');
    return;
  }
  const recordLength = fields.reduce((max, field) => Math.max(max, field.start + field.length), 0);
  const valueFields = fields.flatMap(field => Array.from({ length: field.occurs }, (_, occurrence) => ({
    name: field.occurs > 1 ? `${field.name}[${occurrence + 1}]` : field.name,
    picture: field.picture ?? '',
    usage: field.usage,
    length: Math.max(1, Math.floor(field.length / field.occurs))
  })));
  const panel = vscode.window.createWebviewPanel('recordEditorCreateFile', `Record Editor: Nuevo ${basename(copybookUri.fsPath)}`, vscode.ViewColumn.Active, { enableScripts: true });
  panel.webview.html = renderCreateFilePanelHtml(copybookUri.fsPath, recordLength, encoding, valueFields);

  const records: string[][] = [];
  const validateNewRecord = (values: string[]) => {
    try {
      const writable = writableValueIndexes(undefined, fields, values, encoding);
      return validateRecordValues(fields, values, encoding, writable);
    } catch (error) {
      return [{ field: 'REDEFINES', message: error instanceof Error ? error.message : String(error), severity: 'error' as const }];
    }
  };
  panel.webview.onDidReceiveMessage(async message => {
    if (message.command === 'addRecords') {
      const newRecords: string[][] = Array.isArray(message.records) ? message.records.map((record: unknown): string[] => Array.isArray(record) ? record.map((value: unknown) => String(value ?? '')) : []) : [];
      const issues = newRecords.flatMap((values, row) => validateNewRecord(values).map(issue => ({ ...issue, field: `Fila ${row + 1} · ${issue.field}` })));
      if (issues.length) { panel.webview.postMessage({ command: 'issues', issues }); return; }
      records.push(...newRecords);
      panel.webview.postMessage({ command: 'added', count: records.length });
      return;
    }
    if (message.command === 'addRecord') {
      const values = Array.isArray(message.values) ? message.values.map((value: unknown) => String(value ?? '')) : [];
      const issues = validateNewRecord(values);
      if (issues.length) { panel.webview.postMessage({ command: 'issues', issues }); return; }
      records.push(values);
      panel.webview.postMessage({ command: 'added', count: records.length });
      return;
    }
    if (message.command === 'removeLast') {
      records.pop();
      panel.webview.postMessage({ command: 'count', count: records.length });
      return;
    }
    if (message.command !== 'saveFile') return;
    if (!records.length) { vscode.window.showWarningMessage('Añade al menos un registro antes de guardar.'); return; }
    const output = await vscode.window.showSaveDialog({ title: 'Guardar fichero COBOL nuevo', defaultUri: vscode.Uri.file(join(dirname(copybookUri.fsPath), `${basename(copybookUri.fsPath)}.dat`)), saveLabel: 'Crear fichero' });
    if (!output) return;
    const separator = Buffer.from('\r\n');
    const bytes = records.flatMap(values => {
      const writable = writableValueIndexes(undefined, fields, values, encoding);
      return [Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, values, encoding, writable)), separator];
    });
    await vscode.workspace.fs.writeFile(output, Buffer.concat(bytes));
    records.length = 0;
    panel.webview.postMessage({ command: 'saved' });
    vscode.window.showInformationMessage(`Fichero creado: ${basename(output.fsPath)} · ${bytes.length / 2} registro(s).`);
  });
}


async function openStructuredPreviewForFiles(dataUri: vscode.Uri, copybookUri: vscode.Uri, location?: ProblemLocation): Promise<void> {
  const copybook = [copybookUri];
  const dataEncoding = currentDataEncoding();
  if (copybookUri.fsPath.toLowerCase() === dataUri.fsPath.toLowerCase()) {
    vscode.window.showWarningMessage('Seleccionaste el fichero de datos como copybook. Selecciona un archivo .cbl, .cpy o .copybook.');
    return;
  }

  const copybookBytes = await vscode.workspace.fs.readFile(copybookUri);
  const parsedFields = parseCopybookWithCopies(copybookUri.fsPath, decodeCopybookText(copybookBytes));
  if (!parsedFields.length) {
    vscode.window.showWarningMessage(`El archivo seleccionado como copybook no contiene campos interpretables: ${copybookUri.fsPath}`);
    return;
  }

  const copybookRecordLength = parsedFields.reduce((max, field) => Math.max(max, field.start + field.length), 0);
  const maxRecords = vscode.workspace.getConfiguration('recordEditor').get<number>('preview.maxRecords', 20);
  const fileInfo = await statFile(dataUri.fsPath);
  const layout = await detectRecordLayout(dataUri.fsPath, copybookRecordLength);
  const recordLength = layout.recordLength;
  const delimiterLength = layout.delimiterLength;
  const fields = parsedFields
    .filter(field => field.start < recordLength)
    .map(field => ({ ...field, length: Math.min(field.length, recordLength - field.start) }));
  let totalRecords = Math.floor(fileInfo.size / (recordLength + delimiterLength));
  let activeOrder: number[] | undefined;
  const initialStart = location ? Math.floor(location.row / maxRecords) * maxRecords : 0;
  const records = await readRecordPage(dataUri.fsPath, recordLength, initialStart, maxRecords);
  const decoded: StructuredCell[][] = records.map(record => decodeRecord(record, fields, dataEncoding));
  const panel = vscode.window.createWebviewPanel('recordEditorStructuredPreview', 'Record Editor: Datos interpretados', vscode.ViewColumn.Beside, { enableScripts: true });
  panel.webview.html = renderStructuredPanelV4(dataUri.fsPath, `${copybookUri.fsPath} | Codificacion: ${dataEncoding}`, recordLength, decoded, fields, maxRecords, totalRecords, initialStart, location?.fieldIndex, location?.row);
  panel.webview.onDidReceiveMessage(async message => {
    if (message.command === 'loadPage') {
      try {
        const start = Number(message.start);
        const count = Number(message.count);
        const rowNumbers = activeOrder ? activeOrder.slice(start, start + count) : Array.from({ length: count }, (_, index) => start + index).filter(row => row < totalRecords);
        const pageRecords = activeOrder
          ? await readRecordIndexes(dataUri.fsPath, recordLength, rowNumbers)
          : await readRecordPage(dataUri.fsPath, recordLength, start, count);
        panel.webview.postMessage({ command: 'pageData', start, total: activeOrder?.length ?? totalRecords, rowNumbers, rows: pageRecords.map(record => decodeRecord(record, fields, dataEncoding)) });
      } catch (error) {
        vscode.window.showErrorMessage(`No se pudo cargar la página: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (message.command === 'queryRecords') {
      try {
        const query = String(message.query ?? '').trim();
        const filterMode = String(message.filterMode ?? 'contains');
        const rules = Array.isArray(message.filterRules) ? message.filterRules : [];
        const sortCriteria = Array.isArray(message.sortCriteria) ? message.sortCriteria : [];
        const results = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Record Editor: procesando registros', cancellable: true }, (progress, token) =>
          queryRecordsOnDisk(dataUri.fsPath, fields, recordLength, totalRecords, dataEncoding, query, Number(message.fieldIndex ?? -1), filterMode, rules, sortCriteria, token, (increment, detail) => progress.report({ increment, message: detail }))
        );
        activeOrder = results.map(result => result.row);
        const start = Math.max(0, Number(message.start) || 0);
        const rowNumbers = activeOrder.slice(start, start + maxRecords);
        const pageRecords = await readRecordIndexes(dataUri.fsPath, recordLength, rowNumbers);
        panel.webview.postMessage({ command: 'pageData', start, total: activeOrder.length, rowNumbers, rows: pageRecords.map(record => decodeRecord(record, fields, dataEncoding)), queryComplete: true });
      } catch (error) {
        vscode.window.showErrorMessage(`No se pudo procesar el fichero: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (message.command === 'searchRecords') {
      const query = String(message.query ?? '').trim();
      const filterMode = String(message.filterMode ?? 'contains');
      if (!query && filterMode !== 'empty' && filterMode !== 'numeric') { vscode.window.showWarningMessage('Indica un texto para buscar en el fichero.'); return; }
      try {
        const results = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Record Editor: búsqueda global', cancellable: true }, (progress, token) =>
          searchRecordsOnDisk(dataUri.fsPath, fields, recordLength, totalRecords, dataEncoding, query, Number(message.fieldIndex ?? -1), filterMode, token, (increment, detail) => progress.report({ increment, message: detail }))
        );
        panel.webview.postMessage({ command: 'searchResults', query, results: results.map(result => ({ row: result.row, preview: result.values.slice(0, 4).join(' | ') })), limited: results.length === 500 });
      } catch (error) {
        vscode.window.showErrorMessage(`No se pudo completar la búsqueda global: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (message.command === 'insertEditorSelection') {
      try {
        const records = recordsFromEditorSelection(fields, recordLength, dataEncoding);
        panel.webview.postMessage({ command: 'insertEditorSelection', records });
        vscode.window.showInformationMessage(`${records.length} registro(s) preparado(s) desde la selección.`);
      } catch (error) {
        vscode.window.showWarningMessage(`No se pudo insertar la selección: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (message.command === 'readClipboard') {
      try {
        panel.webview.postMessage({ command: 'clipboardText', text: await vscode.env.clipboard.readText() });
      } catch (error) {
        vscode.window.showWarningMessage(`No se pudo leer el portapapeles: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (message.command === 'writeClipboard') {
      try {
        await vscode.env.clipboard.writeText(String(message.text ?? ''));
      } catch (error) {
        vscode.window.showWarningMessage(`No se pudo copiar al portapapeles: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (message.command !== 'saveRecords' && message.command !== 'validateRecords') return;
    try {
      const original = await vscode.workspace.fs.readFile(dataUri);
      const currentRecords = splitRecords(original, recordLength, Number.MAX_SAFE_INTEGER);
      const issues: RecordProblem[] = [];
      for (const change of message.records) {
        const row = Number(change.row);
        const sourceRecord = change.isNew ? undefined : currentRecords[row];
        if (!change.isNew && !sourceRecord) throw new Error(`Registro ${row + 1} no encontrado.`);
        const writable = writableValueIndexes(sourceRecord, fields, change.values, dataEncoding);
        for (const issue of validateRecordValues(fields, change.values, dataEncoding, writable)) {
          const fieldIndex = fieldIndexForName(fields, issue.field);
          issues.push({ row, field: issue.field, fieldIndex, message: issue.message, severity: issue.severity ?? 'error' });
        }
      }
      publishProblems(dataUri, copybookUri, fields, message.records.map((change: { row: number }) => Number(change.row)), issues);
      if (message.command === 'validateRecords' || issues.length) {
        panel.webview.postMessage({ issues });
        if (issues.length) vscode.window.showWarningMessage(`Se encontraron ${issues.length} error(es) de validación.`);
        else vscode.window.showInformationMessage('Los cambios son válidos.');
        if (message.command === 'validateRecords' || issues.length) return;
      }
      const mutation = applyRecordChanges(original, fields, recordLength, dataEncoding, delimiterLength, message.records as RecordChange[]);
      const saved = await safeReplaceFile(dataUri.fsPath, mutation.bytes, original);
      totalRecords += mutation.addedRecords;
      panel.webview.postMessage({ saved: true, added: mutation.addedRecords, total: totalRecords });
      vscode.window.showInformationMessage(`${message.records.length} registro(s) guardado(s). Backup: ${basename(saved.backupPath)}.`);
    } catch (error) {
      vscode.window.showErrorMessage(`No se pudo validar o guardar el registro: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}


async function searchRecordsOnDisk(filePath: string, fields: ReturnType<typeof parseCopybook>, recordLength: number, totalRecords: number, encoding: DataEncoding, query: string, fieldIndex: number, filterMode: string, token: vscode.CancellationToken, report: (increment: number, message: string) => void): Promise<DiskSearchResult[]> {
  const exactMatch = query.startsWith('=');
  const normalizedQuery = (exactMatch ? query.slice(1) : query).toLowerCase();
  const delimiterLength = await detectRecordDelimiter(filePath, recordLength);
  const stride = recordLength + delimiterLength;
  const batchSize = 256;
  const matches: DiskSearchResult[] = [];
  const indexKey = `${filePath}|${fieldIndex}|${encoding}`;
  const index = fieldIndex >= 0 ? (temporaryFieldIndexes.get(indexKey) ?? new Map<string, number[]>()) : undefined;
  if (index && !temporaryFieldIndexes.has(indexKey)) temporaryFieldIndexes.set(indexKey, index);
  if (exactMatch && index?.has(normalizedQuery)) return index.get(normalizedQuery)!.slice(0, 500).map(row => ({ row, values: ['Coincidencia exacta indexada'] }));
  const handle = await openFile(filePath, 'r');
  try {
    for (let start = 0; start < totalRecords; start += batchSize) {
      if (token.isCancellationRequested) break;
      const count = Math.min(batchSize, totalRecords - start);
      const buffer = Buffer.alloc(stride * count);
      const result = await handle.read(buffer, 0, buffer.length, start * stride);
      for (let offset = 0, row = start; offset + recordLength <= result.bytesRead; offset += stride, row++) {
        const decoded = decodeRecord(buffer.subarray(offset, offset + recordLength), fields, encoding);
        const values = decoded.map(value => value.value);
        if (index && fieldIndex < values.length) {
          const key = values[fieldIndex].trim().toLowerCase();
          const rows = index.get(key) ?? [];
          if (rows.length < 250) rows.push(row);
          index.set(key, rows);
        }
        const matchesValue = (value: string | undefined) => {
          const text = String(value ?? '').trim().toLowerCase();
          if (filterMode === 'empty') return !text;
          if (filterMode === 'numeric') return /^[+-]?(?:\d+(?:[.,]\d+)?|\d*[.,]\d+)$/.test(text.replace(/\s/g, ''));
          if (filterMode === 'equals' || exactMatch) return text === normalizedQuery;
          if (filterMode === 'starts') return text.startsWith(normalizedQuery);
          return text.includes(normalizedQuery);
        };
        const found = fieldIndex >= 0 ? matchesValue(values[fieldIndex]) : values.some(matchesValue);
        if (found && matches.length < 500) matches.push({ row, values });
      }
      report((count / totalRecords) * 100, `Buscando registro ${Math.min(start + count, totalRecords).toLocaleString()} de ${totalRecords.toLocaleString()}`);
      if (matches.length >= 500) break;
    }
  } finally {
    await handle.close();
  }
  return matches;
}

async function queryRecordsOnDisk(filePath: string, fields: ReturnType<typeof parseCopybook>, recordLength: number, totalRecords: number, encoding: DataEncoding, query: string, fieldIndex: number, filterMode: string, rules: RecordFilterRule[], sortCriteria: RecordSortCriterion[], token: vscode.CancellationToken, report: (increment: number, message: string) => void): Promise<DiskSearchResult[]> {
  const delimiterLength = await detectRecordDelimiter(filePath, recordLength);
  const stride = recordLength + delimiterLength;
  const batchSize = 256;
  const matches: DiskSearchResult[] = [];
  const normalizedQuery = query.trim().replace(/^=/, '').toLowerCase();
  const matchesValue = (value: string | undefined, operator: string, expected: string, ignoreCase = true): boolean => {
    const raw = String(value ?? '').trim();
    const text = ignoreCase ? raw.toLowerCase() : raw;
    const target = ignoreCase ? expected.toLowerCase() : expected;
    if (operator === 'empty') return !text;
    if (operator === 'numeric') return /^[+-]?(?:\d+(?:[.,]\d+)?|\d*[.,]\d+)$/.test(text.replace(/\s/g, ''));
    if (operator === 'equals') return text === target;
    if (operator === 'starts') return text.startsWith(target);
    return text.includes(target);
  };
  const compare = (left: DiskSearchResult, right: DiskSearchResult): number => {
    for (const criterion of sortCriteria) {
      const a = String(left.values[criterion.field] ?? '').trim();
      const b = String(right.values[criterion.field] ?? '').trim();
      const numericA = /^[+-]?(?:\d+(?:[.,]\d+)?|\d*[.,]\d+)$/.test(a);
      const numericB = /^[+-]?(?:\d+(?:[.,]\d+)?|\d*[.,]\d+)$/.test(b);
      const result = numericA && numericB
        ? Number(a.replace(',', '.')) - Number(b.replace(',', '.'))
        : a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
      if (result) return criterion.direction * result;
    }
    return left.row - right.row;
  };
  const handle = await openFile(filePath, 'r');
  try {
    for (let start = 0; start < totalRecords; start += batchSize) {
      if (token.isCancellationRequested) break;
      const count = Math.min(batchSize, totalRecords - start);
      const buffer = Buffer.alloc(stride * count);
      const result = await handle.read(buffer, 0, buffer.length, start * stride);
      for (let offset = 0, row = start; offset + recordLength <= result.bytesRead; offset += stride, row++) {
        const decoded = decodeRecord(buffer.subarray(offset, offset + recordLength), fields, encoding);
        const values = decoded.map(value => value.value);
        const quickMatch = !query || (fieldIndex >= 0
          ? matchesValue(values[fieldIndex], filterMode, normalizedQuery, true)
          : values.some(value => matchesValue(value, filterMode, normalizedQuery, true)));
        const ruleMatch = rules.length === 0 || rules.every(rule => matchesValue(values[rule.field], rule.operator, String(rule.value ?? ''), rule.ignoreCase !== false));
        if (quickMatch && ruleMatch) matches.push({ row, values });
      }
      report((count / totalRecords) * 100, `Procesando registro ${Math.min(start + count, totalRecords).toLocaleString()} de ${totalRecords.toLocaleString()}`);
    }
  } finally {
    await handle.close();
  }
  if (sortCriteria.length) matches.sort(compare);
  return matches;
}

async function openRawInspection(): Promise<void> {
  const uri = await selectFileUri('Selecciona el fichero para inspección en bruto');
  if (!uri) return;
  const info = await statFile(uri.fsPath);
  const sample = await readRawSample(uri.fsPath, 256 * 1024);
  const bytes = Buffer.from(sample);
  const hasCrLf = bytes.includes(Buffer.from([0x0d, 0x0a]));
  const hasLf = bytes.includes(0x0a);
  const separator = hasCrLf ? 'CR/LF (Windows)' : hasLf ? 'LF (Unix/Linux)' : 'sin separadores detectados';
  const rows = rawRows(bytes, separator).map((row, index) => `<tr><td>${index + 1}</td><td>${row.length}</td><td class="raw-text">${escapeHtml(Buffer.from(row).toString('latin1').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '·'))}</td><td class="hex">${toHex(row)}</td></tr>`).join('');
  const panel = vscode.window.createWebviewPanel('recordEditorRawPreview', 'Record Editor: Fichero en bruto', vscode.ViewColumn.Beside, { enableScripts: false });
  panel.webview.html = `<!doctype html><html><head><meta charset="utf-8"><style>:root{color-scheme:dark}body{padding:18px 22px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}h1{font-size:20px;margin-bottom:6px}.meta{color:var(--vscode-descriptionForeground);font-size:12px;margin-bottom:16px}.notice{padding:10px 12px;border-left:3px solid var(--vscode-focusBorder);background:var(--vscode-textBlockQuote-background);margin-bottom:12px}.wrap{max-height:calc(100vh - 170px);overflow:auto;border:1px solid var(--vscode-panel-border);border-radius:6px}table{border-collapse:separate;border-spacing:0;min-width:100%}th{position:sticky;top:0;background:var(--vscode-editorGroupHeader-tabsBackground);padding:9px;text-align:left}td{padding:7px 9px;border-top:1px solid var(--vscode-panel-border);vertical-align:top}.raw-text{white-space:pre-wrap;min-width:420px}.hex{font-family:var(--vscode-editor-font-family);color:var(--vscode-descriptionForeground);white-space:nowrap}</style></head><body><h1>Inspección en bruto</h1><div class="meta" title="${escapeHtml(uri.fsPath)}">${escapeHtml(uri.fsPath)} · ${info.size.toLocaleString()} bytes · muestra ${(bytes.length / 1024).toFixed(1)} KB</div><div class="notice">Esta vista no interpreta el copybook ni modifica el fichero. Separadores detectados: <strong>${separator}</strong>.</div><div class="wrap"><table><thead><tr><th>#</th><th>Bytes</th><th>Contenido bruto</th><th>Hexadecimal</th></tr></thead><tbody>${rows || '<tr><td colspan="4">No hay datos para mostrar.</td></tr>'}</tbody></table></div></body></html>`;
}

async function readRawSample(filePath: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await openFile(filePath, 'r');
  try { const buffer = Buffer.alloc(maxBytes); const result = await handle.read(buffer, 0, maxBytes, 0); return buffer.subarray(0, result.bytesRead); }
  finally { await handle.close(); }
}

function rawRows(bytes: Buffer, separator: string): Buffer[] {
  if (separator === 'CR/LF (Windows)' || separator === 'LF (Unix/Linux)') {
    return bytes.toString('latin1').split(/\r?\n/).filter(Boolean).slice(0, 100).map(line => Buffer.from(line, 'latin1'));
  }
  return Array.from({ length: Math.min(100, Math.ceil(bytes.length / 256)) }, (_, index) => bytes.subarray(index * 256, Math.min(bytes.length, (index + 1) * 256)));
}

function toHex(bytes: Uint8Array): string { return Array.from(bytes.subarray(0, 96)).map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ') + (bytes.length > 96 ? ' …' : ''); }



async function openPreview(): Promise<void> {
  return openRawInspection();
  /* Legacy text/copybook preview retained below for compatibility. */
  const document = (await selectDocument('Selecciona el fichero de datos COBOL'))!;
  if (!document) return;
  const text = document.getText();
  const isCopybook = /\.(cpy|copybook)$/i.test(document.fileName) || (/\bPIC\b/i.test(text) && /^\s*\d{2}\s+[A-Z0-9-]+/im.test(text));
  const panel = vscode.window.createWebviewPanel('recordEditorPreview', isCopybook ? 'Record Editor: Copybook' : 'Record Editor: Preview', vscode.ViewColumn.Beside, { enableScripts: false });

  if (isCopybook) {
    const fields = parseCopybook(text);
    const rows = fields.map(field => `<tr><td>${field.level}</td><td>${escapeHtml(field.name)}</td><td>${escapeHtml(field.picture ?? '')}</td><td>${field.start + 1}</td><td>${field.length}</td><td>${field.logicalLength}</td><td>${field.usage}</td><td>${field.occurs}</td></tr>`).join('');
    panel.webview.html = `<!doctype html><html><body><h2>Copybook: ${escapeHtml(document.fileName)}</h2><p>${fields.length} campos elementales detectados.</p><table border="1" cellpadding="5"><thead><tr><th>Nivel</th><th>Campo</th><th>PIC</th><th>Inicio</th><th>Longitud física</th><th>Longitud lógica</th><th>USAGE</th><th>OCCURS</th></tr></thead><tbody>${rows || '<tr><td colspan="8">No se encontraron campos PIC compatibles.</td></tr>'}</tbody></table></body></html>`;
    return;
  }

  const maxRecords = vscode.workspace.getConfiguration('recordEditor').get<number>('preview.maxRecords', 20);
  const lines = text.split(/\r?\n/).filter(Boolean).slice(0, maxRecords);
  const rows = lines.map((line, index) => `<tr><td>${index + 1}</td><td>${escapeHtml(line)}</td></tr>`).join('');
  panel.webview.html = `<!doctype html><html><body><h2>Preview: ${escapeHtml(document.fileName)}</h2><table border="1" cellpadding="5"><thead><tr><th>#</th><th>Registro</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
}

function fieldIndexForName(fields: ReturnType<typeof parseCopybook>, name: string): number {
  let index = 0;
  for (const field of fields) {
    for (let occurrence = 0; occurrence < field.occurs; occurrence++, index++) {
      const candidate = field.occurs > 1 ? `${field.name}[${occurrence + 1}]` : field.name;
      if (candidate === name) return index;
    }
  }
  return 0;
}

function fieldLayoutForIndex(fields: ReturnType<typeof parseCopybook>, index: number): { start: number; length: number } {
  let current = 0;
  for (const field of fields) {
    const occurrenceLength = Math.max(1, Math.ceil(field.length / Math.max(1, field.occurs)));
    for (let occurrence = 0; occurrence < field.occurs; occurrence++, current++) {
      if (current === index) return { start: field.start + occurrence * occurrenceLength, length: occurrenceLength };
    }
  }
  return { start: 0, length: 1 };
}

function publishProblems(dataUri: vscode.Uri, copybookUri: vscode.Uri, fields: ReturnType<typeof parseCopybook>, validatedRows: number[], issues: RecordProblem[]): void {
  const fileKey = dataUri.toString();
  const byField = problemsByFile.get(fileKey) ?? new Map<string, RecordProblem>();
  const rows = new Set(validatedRows);
  for (const key of [...byField.keys()]) if (rows.has(Number(key.split(':', 1)[0]))) byField.delete(key);
  for (const issue of issues) byField.set(`${issue.row}:${issue.fieldIndex}`, issue);
  problemsByFile.set(fileKey, byField);

  for (const key of [...problemLocations.keys()]) if (key.startsWith(`${fileKey}|`)) problemLocations.delete(key);
  const diagnostics: vscode.Diagnostic[] = [];
  for (const issue of byField.values()) {
    const { start, length } = fieldLayoutForIndex(fields, issue.fieldIndex);
    const range = new vscode.Range(new vscode.Position(issue.row, start), new vscode.Position(issue.row, start + length));
    const code = `RE-${issue.row + 1}-${issue.fieldIndex + 1}`;
    const severity = issue.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error;
    const diagnostic = new vscode.Diagnostic(range, `${issue.field}: ${issue.message}`, severity);
    diagnostic.source = 'Record Editor';
    diagnostic.code = code;
    diagnostics.push(diagnostic);
    problemLocations.set(`${fileKey}|${code}`, { dataUri: dataUri.toString(), copybookUri: copybookUri.toString(), row: issue.row, fieldIndex: issue.fieldIndex });
  }
  validationDiagnostics.set(dataUri, diagnostics);
}

async function validateFile(): Promise<void> {
  const dataDocument = await selectDocument('Selecciona el fichero de datos');
  if (!dataDocument) return;
  const copybookUri = await resolveCopybook(dataDocument.uri);
  if (!copybookUri) return;
  const copybookDocument = await vscode.workspace.openTextDocument(copybookUri);
  const fields = parseCopybookWithCopies(copybookUri.fsPath, copybookDocument.getText());
  if (!fields.length) { vscode.window.showWarningMessage('No se encontraron campos elementales compatibles en el copybook.'); return; }
  const recordLength = fields.reduce((max, field) => Math.max(max, field.start + field.length), 0);
  const records = dataDocument.getText().split(/\r?\n/).filter(Boolean);
  const issues: RecordProblem[] = [];
  records.forEach((record, row) => {
    const bytes = Buffer.from(record.padEnd(recordLength, ' '), 'latin1').subarray(0, recordLength);
    const values = decodeRecord(bytes, fields, currentDataEncoding()).map(value => value.value);
    for (const issue of validateRecordValues(fields, values, currentDataEncoding())) {
      issues.push({ row, field: issue.field, fieldIndex: fieldIndexForName(fields, issue.field), message: issue.message, severity: issue.severity ?? 'error' });
    }
    if (record.length < recordLength) issues.push({ row, field: 'REGISTRO', fieldIndex: 0, message: `registro mas corto que la longitud esperada (${recordLength})`, severity: 'warning' });
  });
  publishProblems(dataDocument.uri, copybookUri, fields, records.map((_record, row) => row), issues);
  const errors = issues.filter(issue => issue.severity === 'error').length;
  const warnings = issues.length - errors;
  if (issues.length) vscode.window.showWarningMessage(`Validacion finalizada: ${errors} error(es) y ${warnings} advertencia(s). Revisa Problems.`);
  else vscode.window.showInformationMessage(`Validacion correcta: ${records.length} registros de ${recordLength} posiciones.`);
  return;
  const invalid = records.filter(record => record.length < recordLength);
  const message = invalid.length === 0 ? `Validación correcta: ${records.length} registros de ${recordLength} posiciones.` : `${invalid.length} registros son más cortos que la longitud esperada (${recordLength}).`;
  invalid.length === 0 ? vscode.window.showInformationMessage(message) : vscode.window.showWarningMessage(message);
}

async function scanCharacters(): Promise<void> {
  const document = await selectDocument('Selecciona el fichero a revisar');
  if (!document) return;
  const findings: string[] = [];
  for (let line = 0; line < document.lineCount; line++) {
    const text = document.lineAt(line).text;
    for (let column = 0; column < text.length; column++) if (text.charCodeAt(column) > 127) findings.push(`${line + 1}:${column + 1} U+${text.charCodeAt(column).toString(16).toUpperCase()}`);
  }
  if (!findings.length) { vscode.window.showInformationMessage('No se encontraron caracteres fuera de ASCII.'); return; }
  const channel = vscode.window.createOutputChannel('Record Editor');
  channel.clear(); channel.appendLine(`Caracteres encontrados en ${document.fileName}:`); findings.forEach(item => channel.appendLine(item)); channel.show(true);
  vscode.window.showWarningMessage(`Se encontraron ${findings.length} caracteres fuera de ASCII.`);
}

async function convertCsvToCobol(): Promise<void> {
  const csv = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Selecciona el CSV de origen', openLabel: 'Usar CSV', filters: { 'CSV': ['csv', 'txt'], 'Todos los archivos': ['*'] } });
  if (!csv?.[0]) return;
  const copybook = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Selecciona el copybook COBOL', openLabel: 'Usar copybook', filters: { 'Copybooks COBOL': ['cpy', 'cbl', 'cob', 'copybook'], 'Todos los archivos': ['*'] } });
  if (!copybook?.[0]) return;
  const fields = parseCopybookWithCopies(copybook[0].fsPath, decodeCopybookText(await vscode.workspace.fs.readFile(copybook[0])));
  if (!fields.length) { vscode.window.showWarningMessage('No se encontraron campos utilizables en el copybook.'); return; }
  const source = Buffer.from(await vscode.workspace.fs.readFile(csv[0])).toString('utf8').replace(/^\uFEFF/, '');
  const table = parseCsv(source);
  if (table.length < 2) { vscode.window.showWarningMessage('El CSV debe contener cabecera y al menos una fila de datos.'); return; }
  const [header, ...rows] = table;
  const columns = mapCsvColumns(fields, header);
  const unmapped = fields.filter(field => !field.filler && columns.get(normalizeCsvName(field.name)) === undefined).map(field => field.name);
  if (unmapped.length) {
    const proceed = await vscode.window.showWarningMessage(`${unmapped.length} campos del copybook no tienen columna CSV y se rellenarán en blanco.`, 'Continuar', 'Cancelar');
    if (proceed !== 'Continuar') return;
  }
  const output = await vscode.window.showSaveDialog({ title: 'Guardar fichero COBOL', defaultUri: vscode.Uri.file(`${csv[0].fsPath}.dat`), saveLabel: 'Convertir' });
  if (!output) return;
  const encoding = currentDataEncoding();
  const recordLength = fields.reduce((max, field) => Math.max(max, field.start + field.length), 0);
  const errors: string[] = [];
  let truncated = 0;
  const records = rows.map((row, rowIndex) => {
    const values = fields.flatMap(field => Array.from({ length: field.occurs }, () => {
      const sourceValue = field.filler ? '' : (row[columns.get(normalizeCsvName(field.name)) ?? -1] ?? '');
      const fitted = fitCsvValue(sourceValue, field);
      if (fitted.length < String(sourceValue).trimEnd().length) truncated++;
      return fitted;
    }));
    let writable: ReadonlySet<number>;
    try {
      writable = writableValueIndexes(undefined, fields, values, encoding);
    } catch (error) {
      errors.push(`Fila ${rowIndex + 2}, REDEFINES: ${error instanceof Error ? error.message : String(error)}`);
      return Buffer.alloc(recordLength);
    }
    const issues = validateRecordValues(fields, values, encoding, writable);
    issues.forEach(issue => errors.push(`Fila ${rowIndex + 2}, ${issue.field}: ${issue.message}`));
    return Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, values, encoding, writable));
  });
  if (errors.length) { vscode.window.showErrorMessage(`Conversión cancelada: ${errors.length} error(es). ${errors[0]}`); return; }
  await vscode.workspace.fs.writeFile(output, Buffer.concat(records.flatMap(record => [record, Buffer.from('\r\n')])));
  vscode.window.showInformationMessage(`CSV convertido: ${basename(output.fsPath)} · ${records.length.toLocaleString()} registros de ${recordLength} bytes.${truncated ? ` Se recortaron ${truncated.toLocaleString()} valores de texto al ancho de la copybook.` : ''}`);
}

function normalizeCsvName(value: string): string { return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function csvFieldVariants(name: string): string[] {
  const normalized = normalizeCsvName(name);
  const shortName = normalized.replace(/^WS\d*/, '');
  const aliases: Record<string, string[]> = { PAN: ['TARJETA'], TXS: ['TXSENEECC'], NOMCOMERCIO: ['NOMBRECOMERCIO'], INTERESAVOLVER: ['INTERESADEVOLVER1707', 'INTERESADEVOLVER'], INSTERESCOMPLE: ['INTERESADEVOLVERCOMPLEMENTARIOFAFV2307', 'INTERESADEVOLVERCOMPLEMENTARIO'], MONTOTOT: ['MONTOTOTALADEVOLVER', 'MONTOTOTAL'], TOTGENERAL: ['TOTALGENERAL'] };
  return [...new Set([normalized, shortName, ...(aliases[shortName] ?? [])])];
}
function mapCsvColumns(fields: ReturnType<typeof parseCopybook>, header: string[]): Map<string, number> {
  const headers = header.map(normalizeCsvName); const result = new Map<string, number>();
  for (const field of fields) {
    if (field.filler) continue;
    const key = normalizeCsvName(field.name), variants = csvFieldVariants(field.name);
    let index = headers.findIndex(value => variants.includes(value));
    if (index < 0) {
      const candidates = headers.map((value, candidate) => ({ value, candidate, score: Math.max(...variants.map(variant => {
        if (value === variant) return 10000;
        if (value.startsWith(variant)) return 5000 - (value.length - variant.length);
        if (variant.startsWith(value)) return 3000 - (variant.length - value.length);
        return value.length >= 4 && value.includes(variant) ? 1000 - (value.length - variant.length) : -1;
      })) })).filter(item => item.score >= 0).sort((left, right) => right.score - left.score);
      if (candidates.length && (candidates.length === 1 || candidates[0].score > candidates[1].score)) index = candidates[0].candidate;
    }
    if (index >= 0) result.set(key, index);
  }
  return result;
}
function fitCsvValue(value: string, field: ReturnType<typeof parseCopybook>[number]): string {
  const text = String(value ?? '');
  const numeric = !!field.picture && /^[S9ZV*(),.+\-\d]+$/i.test(field.picture.replace(/\s+/g, ''));
  if (numeric) {
    const compact = text.trim().replace(/\s+/g, '');
    // En CSV financieros, "-", vacío y N/A suelen representar importe cero.
    if (!compact || /^-+$/.test(compact) || /^(N\/?A|NULL)$/i.test(compact)) return '';
    const normalized = normalizeCsvNumber(compact);
    const decimals = csvDecimalPlaces(field.picture);
    // El CSV expresa importes humanos (2665), mientras PIC ...V99 guarda
    // decimales implícitos. Explicitar .00 evita que se convierta en 26.65.
    return decimals && normalized && !normalized.includes('.') ? `${normalized}.${'0'.repeat(decimals)}` : normalized;
  }
  if (field.usage !== 'DISPLAY') return text.trim();
  const width = Math.max(1, Math.floor(field.length / field.occurs));
  return text.trimEnd().slice(0, width);
}
function normalizeCsvNumber(value: string): string {
  const negative = value.startsWith('-');
  const digits = negative ? value.slice(1) : value;
  const commas = (digits.match(/,/g) ?? []).length, dots = (digits.match(/\./g) ?? []).length;
  if (commas && dots) {
    const decimal = digits.lastIndexOf(',') > digits.lastIndexOf('.') ? ',' : '.';
    const output = digits.replace(decimal === ',' ? /\./g : /,/g, '').replace(decimal, '.');
    return `${negative ? '-' : ''}${output}`;
  }
  if (dots > 1 || commas > 1) return `${negative ? '-' : ''}${digits.replace(/[.,]/g, '')}`;
  const separator = dots ? '.' : commas ? ',' : '';
  if (!separator) return `${negative ? '-' : ''}${digits}`;
  const fraction = digits.split(separator)[1] ?? '';
  return `${negative ? '-' : ''}${fraction.length === 3 ? digits.replace(separator, '') : digits.replace(separator, '.')}`;
}
function csvDecimalPlaces(picture?: string): number {
  const implied = picture?.replace(/\s+/g, '').toUpperCase().match(/V(.+)$/)?.[1];
  if (!implied) return 0;
  let count = 0;
  for (const match of implied.matchAll(/[9Z*](?:\((\d+)\))?/g)) count += Number(match[1] ?? 1);
  return count;
}
function parseCsv(source: string): string[][] {
  const first = source.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = [';', ',', '\t', '|'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows: string[][] = []; let row: string[] = [], value = '', quoted = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index], next = source[index + 1];
    if (char === '"' && quoted && next === '"') { value += '"'; index++; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (char === delimiter && !quoted) { row.push(value); value = ''; continue; }
    if ((char === '\n' || char === '\r') && !quoted) { if (char === '\r' && next === '\n') index++; row.push(value); if (row.some(cell => cell.length)) rows.push(row); row = []; value = ''; continue; }
    value += char;
  }
  row.push(value); if (row.some(cell => cell.length)) rows.push(row);
  return rows;
}

async function selectDocument(placeHolder: string): Promise<vscode.TextDocument | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (editor) return editor.document;
  const files = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Abrir fichero', title: placeHolder });
  return files?.[0] ? vscode.workspace.openTextDocument(files[0]) : undefined;
}

async function selectFileUri(placeHolder: string): Promise<vscode.Uri | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.uri.scheme === 'file' && !/\.(cbl|cob|cpy|copybook)$/i.test(editor.document.fileName)) return editor.document.uri;
  const files = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Seleccionar fichero', title: placeHolder });
  return files?.[0];
}

export function deactivate(): void {}
