import * as vscode from 'vscode';
import { Buffer } from 'node:buffer';
import { basename, dirname, extname, join, relative, resolve as resolvePath, sep } from 'node:path';
import { open as openFile, stat as statFile } from 'node:fs/promises';
import { parseCopybook } from './copybookParser';
import { decodeCopybookText, parseCopybookWithCopies } from './copybookLoader';
import { decodeRecord, encodeRecord, replaceRecord, splitRecords, validateRecordValues } from './recordDecoder';
import { DataEncoding, encodeText, normalizeDataEncoding } from './dataEncoding';
import { generateFromOracle, manageOracleProfiles } from './oracleGenerator';
import { detectRecordDelimiter, detectRecordLayout, readRecordIndexes, readRecordPage } from './recordFile';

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
    view.webview.onDidReceiveMessage(async message => {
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
      this.update();
    }
  }

  private async openPreview(): Promise<void> {
    if (!this.dataUri) {
      vscode.window.showWarningMessage('Selecciona primero el fichero de datos.');
      return;
    }
    if (!this.copybookUri) {
      vscode.window.showWarningMessage('Selecciona primero el copybook.');
      return;
    }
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
    const dataName = this.dataUri ? basename(this.dataUri.fsPath) : 'No seleccionado';
    const copybookName = this.copybookUri ? basename(this.copybookUri.fsPath) : 'No seleccionado';
    const dataReady = this.dataUri ? 'ready' : '';
    const copybookReady = this.copybookUri ? 'ready' : '';
    const dataStatus = this.dataUri ? 'Cargado' : 'Pendiente';
    const copybookStatus = this.copybookUri ? 'Cargado' : 'Pendiente';
    const nonce = `${Date.now()}${Math.random().toString(16).slice(2)}`;
    return `<!doctype html>
      <html lang="es">
      <head>
        <meta charset="UTF-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${webview.cspSource}; script-src 'nonce-${nonce}';">
        <style>
          * { box-sizing: border-box; }
          body { margin: 0; padding: 16px 14px 20px; color: var(--vscode-foreground); background: var(--vscode-sideBar-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
          .brand { display: flex; align-items: center; gap: 9px; margin-bottom: 20px; }
          .brand-mark { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 8px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); font-size: 11px; font-weight: 700; letter-spacing: .4px; }
          .brand-name { font-weight: 700; letter-spacing: .2px; }
          .eyebrow { margin: 0 0 5px; color: var(--vscode-textLink-foreground); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .7px; }
          h2 { margin: 0; font-size: 19px; line-height: 1.25; }
          .intro { margin: 8px 0 18px; color: var(--vscode-descriptionForeground); line-height: 1.45; }
          .steps { display: flex; align-items: center; gap: 6px; margin: 0 0 16px; color: var(--vscode-descriptionForeground); font-size: 11px; }
          .step { display: flex; align-items: center; gap: 5px; white-space: nowrap; }
          .step-number { display: grid; place-items: center; width: 18px; height: 18px; border: 1px solid var(--vscode-input-border); border-radius: 50%; font-size: 10px; }
          .step-line { flex: 1; height: 1px; background: var(--vscode-panel-border); }
          .card { margin: 10px 0; padding: 11px; border: 1px solid var(--vscode-panel-border); border-radius: 7px; background: color-mix(in srgb, var(--vscode-editor-background) 38%, transparent); }
          .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
          .card-title { display: flex; align-items: center; gap: 7px; font-weight: 600; }
          .card-icon { color: var(--vscode-textLink-foreground); font-size: 15px; }
          .badge { padding: 2px 6px; border-radius: 10px; color: var(--vscode-descriptionForeground); background: var(--vscode-badge-background); font-size: 10px; }
          .badge.ready { color: var(--vscode-testing-iconPassed); }
          .file { display: block; margin: 9px 0; padding: 7px 8px; border-radius: 4px; color: var(--vscode-descriptionForeground); background: var(--vscode-input-background); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
          .file.ready { color: var(--vscode-foreground); }
          button { width: 100%; margin: 4px 0 0; padding: 8px 10px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; text-align: center; font-family: inherit; font-size: inherit; }
          button:hover { background: var(--vscode-button-hoverBackground); }
          button.secondary { color: var(--vscode-foreground); background: var(--vscode-input-background); border-color: var(--vscode-input-border); }
          button.secondary:hover { background: var(--vscode-list-hoverBackground); }
          .actions { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--vscode-panel-border); }
          .primary { padding: 10px; font-weight: 600; }
          .hint { margin: 12px 2px 0; color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.4; }
          #clear { font-size: 0; }
          #clear::after { content: 'Limpiar seleccion'; font-size: var(--vscode-font-size); }
        </style>
      </head>
      <body>
        <div class="brand"><span class="brand-mark">RE</span><span class="brand-name">Record Editor</span></div>
        <p class="eyebrow">Vista interpretada</p>
        <h2>Analiza tus registros COBOL</h2>
        <p class="intro">Carga los dos archivos para visualizar, validar y editar los campos del registro.</p>
        <div class="steps"><span class="step"><span class="step-number">1</span> Datos</span><span class="step-line"></span><span class="step"><span class="step-number">2</span> Copybook</span><span class="step-line"></span><span class="step"><span class="step-number">3</span> Vista</span></div>
        <div class="card">
          <div class="card-head"><span class="card-title"><span class="card-icon">▣</span> Fichero de datos</span><span class="badge ${dataReady}">${dataStatus}</span></div>
          <span class="file ${dataReady}" title="${escapeHtml(this.dataUri?.fsPath ?? '')}">${escapeHtml(dataName)}</span>
          <button class="secondary" id="data">Elegir fichero de datos</button>
        </div>
        <div class="card">
          <div class="card-head"><span class="card-title"><span class="card-icon">◇</span> Copybook</span><span class="badge ${copybookReady}">${copybookStatus}</span></div>
          <span class="file ${copybookReady}" title="${escapeHtml(this.copybookUri?.fsPath ?? '')}">${escapeHtml(copybookName)}</span>
          <button class="secondary" id="copybook">Elegir copybook</button>
        </div>
        <div class="actions">
          <button class="primary" id="open">Abrir vista interpretada</button>
          <button class="secondary" id="create">Crear fichero nuevo desde copybook</button>
          <button class="secondary" id="oracle">Generar fichero desde Oracle</button>
          <button class="secondary" id="csv">Convertir CSV a fichero COBOL</button>
          <button class="secondary" id="clear">$(clear-all) Limpiar selección</button>
          <p class="hint">Puedes cambiar cualquiera de los archivos sin cerrar la vista lateral.</p>
        </div>
        <script nonce="${nonce}">
          const vscode = acquireVsCodeApi();
          document.getElementById('data').addEventListener('click', () => vscode.postMessage({ command: 'selectData' }));
          document.getElementById('copybook').addEventListener('click', () => vscode.postMessage({ command: 'selectCopybook' }));
          document.getElementById('open').addEventListener('click', () => vscode.postMessage({ command: 'openPreview' }));
          document.getElementById('create').addEventListener('click', () => vscode.postMessage({ command: 'createFromCopybook' }));
          document.getElementById('oracle').addEventListener('click', () => vscode.postMessage({ command: 'generateOracle' }));
          document.getElementById('csv').addEventListener('click', () => vscode.postMessage({ command: 'convertCsv' }));
          document.getElementById('clear').addEventListener('click', () => vscode.postMessage({ command: 'clear' }));
        </script>
      </body>
      </html>`;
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
    await saveCopybookAssociation(dataUri, copybookUri);
    vscode.window.showInformationMessage(`Copybook asociado: ${basename(copybookUri.fsPath)}`);
  }
}

async function resolveCopybook(dataUri: vscode.Uri): Promise<vscode.Uri | undefined> {
  const associations = vscode.workspace.getConfiguration('recordEditor').get<Record<string, string>>('copybookAssociations', {});
  const key = associationKey(dataUri);
  const configured = associations[key];
  if (configured) {
    const configuredPath = vscode.workspace.workspaceFolders?.[0]
      ? resolvePath(vscode.workspace.workspaceFolders[0].uri.fsPath, configured)
      : configured;
    try { await statFile(configuredPath); return vscode.Uri.file(configuredPath); }
    catch { vscode.window.showWarningMessage(`La asociación guardada ya no existe: ${configured}`); }
  }
  return chooseCopybook(dataUri);
}

async function chooseCopybook(dataUri: vscode.Uri): Promise<vscode.Uri | undefined> {
  const candidates = await findCopybooks(dataUri);
  const dataName = basename(dataUri.fsPath).toLowerCase();
  const exact = candidates.find(candidate => basename(candidate.fsPath).toLowerCase().replace(/\.(cbl|cob|cpy|copybook)$/i, '') === dataName);
  if (exact) { await saveCopybookAssociation(dataUri, exact); return exact; }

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
  const dataBase = basename(dataUri.fsPath).toLowerCase();
  return files.sort((left, right) => copybookScore(right, dataBase, dataUri) - copybookScore(left, dataBase, dataUri)).slice(0, 30);
}

function copybookScore(uri: vscode.Uri, dataBase: string, dataUri: vscode.Uri): number {
  const name = basename(uri.fsPath).toLowerCase();
  const stem = name.replace(/\.(cbl|cob|cpy|copybook)$/i, '');
  let score = 0;
  if (name === dataBase || stem === dataBase) score += 100;
  if (stem.includes(dataBase) || dataBase.includes(stem)) score += 50;
  if (relative(resolvePath(dataUri.fsPath, '..'), uri.fsPath).split(sep).length === 1) score += 20;
  return score;
}

async function manualCopybookSelection(): Promise<vscode.Uri | undefined> {
  const files = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Usar este copybook', title: 'Selecciona el COPYBOOK COBOL (puede no tener extensión)', filters: { 'Todos los archivos (incluye copybooks sin extensión)': ['*'], 'Copybooks con extensión': ['cbl', 'cob', 'cpy', 'copybook'] } });
  return files?.[0];
}

async function saveCopybookAssociation(dataUri: vscode.Uri, copybookUri: vscode.Uri): Promise<void> {
  const config = vscode.workspace.getConfiguration('recordEditor');
  const associations = config.get<Record<string, string>>('copybookAssociations', {});
  const key = associationKey(dataUri);
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const value = folder ? relative(folder, copybookUri.fsPath).replace(/\\/g, '/') : copybookUri.fsPath;
  await config.update('copybookAssociations', { ...associations, [key]: value }, folder ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
}

function associationKey(dataUri: vscode.Uri): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return (folder ? relative(folder, dataUri.fsPath) : basename(dataUri.fsPath)).replace(/\\/g, '/');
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
  const fieldData = JSON.stringify(valueFields).replace(/</g, '\\u003c');
  const nonce = `${Date.now()}${Math.random().toString(16).slice(2)}`;
  const panel = vscode.window.createWebviewPanel('recordEditorCreateFile', `Record Editor: Nuevo ${basename(copybookUri.fsPath)}`, vscode.ViewColumn.Active, { enableScripts: true });
  panel.webview.html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;padding:22px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}h1{margin:0;font-size:22px}.intro{margin:7px 0 18px;color:var(--vscode-descriptionForeground)}.meta{display:flex;gap:18px;flex-wrap:wrap;margin-bottom:16px;padding:10px 12px;border:1px solid var(--vscode-panel-border);border-radius:7px;background:var(--vscode-sideBar-background);font-size:12px}.meta strong{display:block;margin-bottom:3px;color:var(--vscode-descriptionForeground);font-size:10px;text-transform:uppercase}.form{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px}.field{min-width:0;padding:9px;border:1px solid var(--vscode-panel-border);border-radius:6px;background:var(--vscode-sideBar-background)}label{display:block;font-weight:600;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}small{display:block;margin:3px 0 7px;color:var(--vscode-descriptionForeground);font-family:var(--vscode-editor-font-family);font-size:10px}input{width:100%;padding:7px 8px;border:1px solid var(--vscode-input-border);border-radius:4px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);font:inherit}.actions{position:sticky;bottom:0;display:flex;align-items:center;gap:8px;margin:18px -22px -22px;padding:13px 22px;background:var(--vscode-editorGroupHeader-tabsBackground);border-top:1px solid var(--vscode-panel-border)}button{padding:8px 12px;border:1px solid var(--vscode-button-border,transparent);border-radius:4px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);font:inherit;cursor:pointer}button.secondary{color:var(--vscode-foreground);background:var(--vscode-input-background);border-color:var(--vscode-input-border)}#count{margin-left:auto;color:var(--vscode-descriptionForeground);font-size:12px}.issues{display:none;margin:0 0 14px;padding:9px 12px;border-left:3px solid var(--vscode-errorForeground);background:var(--vscode-textBlockQuote-background)}.issues.show{display:block}.issues ul{margin:5px 0 0;padding-left:20px}</style></head><body><h1>Crear fichero desde copybook</h1><p class="intro">Completa un registro campo por campo y pulsa <strong>Añadir registro</strong>. Al guardar se creará un fichero nuevo.</p><div class="meta"><div><strong>Copybook</strong>${escapeHtml(basename(copybookUri.fsPath))}</div><div><strong>Longitud por registro</strong>${recordLength} bytes</div><div><strong>Codificación</strong>${escapeHtml(encoding)}</div></div><div id="issues" class="issues"></div><main id="form" class="form"></main><footer class="actions"><button id="add">Añadir registro</button><button id="undo" class="secondary">Quitar último</button><button id="save" class="secondary">Guardar fichero…</button><span id="count">0 registros preparados</span></footer><script nonce="${nonce}">const vscode=acquireVsCodeApi(),fields=${fieldData},form=document.getElementById('form'),issues=document.getElementById('issues');form.innerHTML=fields.map((field,index)=>'<div class="field"><label title="'+field.name+'">'+field.name+'</label><small>'+field.picture+' · '+field.usage+' · '+field.length+' bytes</small><input data-field="'+index+'" autocomplete="off"></div>').join('');const values=()=>[...form.querySelectorAll('input')].map(input=>input.value);const clear=()=>form.querySelectorAll('input').forEach(input=>input.value='');const status=count=>document.getElementById('count').textContent=count+' registro(s) preparado(s)';document.getElementById('add').addEventListener('click',()=>vscode.postMessage({command:'addRecord',values:values()}));document.getElementById('undo').addEventListener('click',()=>vscode.postMessage({command:'removeLast'}));document.getElementById('save').addEventListener('click',()=>vscode.postMessage({command:'saveFile'}));form.addEventListener('keydown',event=>{if(event.key==='Enter'&&event.ctrlKey){event.preventDefault();vscode.postMessage({command:'addRecord',values:values()})}});window.addEventListener('message',event=>{const data=event.data||{};if(data.command==='added'){clear();status(data.count);form.querySelector('input')?.focus();issues.className='issues'}if(data.command==='count'){status(data.count)}if(data.command==='issues'){issues.innerHTML='<strong>Revisa estos campos:</strong><ul>'+data.issues.map(issue=>'<li>'+issue.field+': '+issue.message+'</li>').join('')+'</ul>';issues.className='issues show'}if(data.command==='saved'){status(0);clear();issues.className='issues'}});form.querySelector('input')?.focus();</script></body></html>`;
  panel.webview.html = renderCreateFileTableV2(copybookUri, recordLength, encoding, fieldData, nonce);

  const records: string[][] = [];
  panel.webview.onDidReceiveMessage(async message => {
    if (message.command === 'addRecords') {
      const newRecords: string[][] = Array.isArray(message.records) ? message.records.map((record: unknown): string[] => Array.isArray(record) ? record.map((value: unknown) => String(value ?? '')) : []) : [];
      const issues = newRecords.flatMap((values, row) => validateRecordValues(fields, values, encoding).map(issue => ({ ...issue, field: `Fila ${row + 1} · ${issue.field}` })));
      if (issues.length) { panel.webview.postMessage({ command: 'issues', issues }); return; }
      records.push(...newRecords);
      panel.webview.postMessage({ command: 'added', count: records.length });
      return;
    }
    if (message.command === 'addRecord') {
      const values = Array.isArray(message.values) ? message.values.map((value: unknown) => String(value ?? '')) : [];
      const issues = validateRecordValues(fields, values, encoding);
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
    const bytes = records.flatMap(values => [Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, values, encoding)), separator]);
    await vscode.workspace.fs.writeFile(output, Buffer.concat(bytes));
    records.length = 0;
    panel.webview.postMessage({ command: 'saved' });
    vscode.window.showInformationMessage(`Fichero creado: ${basename(output.fsPath)} · ${bytes.length / 2} registro(s).`);
  });
}

function renderCreateFileTable(copybookUri: vscode.Uri, recordLength: number, encoding: DataEncoding, fieldData: string, nonce: string): string {
  const copybookName = escapeHtml(basename(copybookUri.fsPath));
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>:root{color-scheme:dark}*{box-sizing:border-box}body{height:100vh;display:flex;flex-direction:column;margin:0;padding:20px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}h1{margin:0;font-size:21px}.intro{margin:6px 0 14px;color:var(--vscode-descriptionForeground)}.meta{display:flex;gap:22px;flex-wrap:wrap;padding:9px 11px;margin-bottom:12px;border:1px solid var(--vscode-panel-border);border-radius:6px;background:var(--vscode-sideBar-background);font-size:12px}.meta strong{display:block;color:var(--vscode-descriptionForeground);font-size:10px;text-transform:uppercase}.issues{display:none;margin-bottom:10px;padding:9px 12px;border-left:3px solid var(--vscode-errorForeground);background:var(--vscode-textBlockQuote-background)}.issues.show{display:block}.issues ul{margin:4px 0 0;padding-left:20px}.table-wrap{flex:1;min-height:140px;overflow:auto;border:1px solid var(--vscode-panel-border);border-radius:6px}table{border-collapse:separate;border-spacing:0;min-width:max-content;width:100%}th{position:sticky;top:0;z-index:1;padding:8px 9px;background:var(--vscode-editorGroupHeader-tabsBackground);border-bottom:1px solid var(--vscode-panel-border);text-align:left;white-space:nowrap;font-size:12px}th small{display:block;margin-top:3px;color:var(--vscode-descriptionForeground);font-weight:400;font-family:var(--vscode-editor-font-family);font-size:10px}td{padding:4px 6px;border-bottom:1px solid var(--vscode-panel-border)}td:first-child,th:first-child{position:sticky;left:0;z-index:2;min-width:44px;text-align:right;background:var(--vscode-editorGroupHeader-tabsBackground)}input{min-width:132px;width:100%;padding:6px 7px;border:1px solid var(--vscode-input-border);border-radius:3px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);font:inherit}.actions{display:flex;align-items:center;gap:8px;padding-top:12px}button{padding:8px 11px;border:1px solid var(--vscode-button-border,transparent);border-radius:4px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);font:inherit;cursor:pointer}button.secondary{color:var(--vscode-foreground);background:var(--vscode-input-background);border-color:var(--vscode-input-border)}#count{margin-left:auto;color:var(--vscode-descriptionForeground);font-size:12px}</style></head><body><h1>Crear fichero desde copybook</h1><p class="intro">Añade filas y completa los campos directamente en la tabla. Las filas se validan antes de agregarlas al fichero.</p><div class="meta"><div><strong>Copybook</strong>${copybookName}</div><div><strong>Longitud</strong>${recordLength} bytes por registro</div><div><strong>Codificación</strong>${escapeHtml(encoding)}</div></div><div id="issues" class="issues"></div><div class="table-wrap"><table><thead id="head"></thead><tbody id="body"></tbody></table></div><footer class="actions"><button id="addRow" class="secondary">+ Nueva fila</button><button id="removeRow" class="secondary">Quitar fila</button><button id="addRecords">Añadir registros</button><button id="undo" class="secondary">Quitar último añadido</button><button id="save" class="secondary">Guardar fichero…</button><span id="count">0 registros preparados</span></footer><script nonce="${nonce}">const vscode=acquireVsCodeApi(),fields=${fieldData},head=document.getElementById('head'),body=document.getElementById('body'),issues=document.getElementById('issues');let rows=[fields.map(()=> '')];const h=value=>String(value??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');const render=()=>{head.innerHTML='<tr><th>#</th>'+fields.map(field=>'<th title="'+h(field.name)+'">'+h(field.name)+'<small>'+h(field.picture)+' · '+h(field.usage)+'</small></th>').join('')+'</tr>';body.innerHTML=rows.map((values,row)=>'<tr><td>'+ (row+1) +'</td>'+values.map((value,column)=>'<td><input data-row="'+row+'" data-column="'+column+'" value="'+h(value)+'"></td>').join('')+'</tr>').join('');body.querySelectorAll('input').forEach(input=>input.addEventListener('input',event=>{rows[Number(event.target.dataset.row)][Number(event.target.dataset.column)]=event.target.value}));};const status=count=>document.getElementById('count').textContent=count+' registro(s) preparado(s)';document.getElementById('addRow').addEventListener('click',()=>{rows.push(fields.map(()=>''));render();body.querySelector('tr:last-child input')?.focus()});document.getElementById('removeRow').addEventListener('click',()=>{if(rows.length>1){rows.pop();render()}});document.getElementById('addRecords').addEventListener('click',()=>vscode.postMessage({command:'addRecords',records:rows}));document.getElementById('undo').addEventListener('click',()=>vscode.postMessage({command:'removeLast'}));document.getElementById('save').addEventListener('click',()=>vscode.postMessage({command:'saveFile'}));document.addEventListener('keydown',event=>{if(event.ctrlKey&&event.key==='Enter'){event.preventDefault();vscode.postMessage({command:'addRecords',records:rows)}});window.addEventListener('message',event=>{const data=event.data||{};if(data.command==='added'){rows=[fields.map(()=> '')];render();status(data.count);issues.className='issues';body.querySelector('input')?.focus()}if(data.command==='count')status(data.count);if(data.command==='issues'){issues.innerHTML='<strong>Revisa estos campos:</strong><ul>'+data.issues.map(issue=>'<li>'+h(issue.field)+': '+h(issue.message)+'</li>').join('')+'</ul>';issues.className='issues show'}if(data.command==='saved'){rows=[fields.map(()=> '')];render();status(0);issues.className='issues'}});render();body.querySelector('input')?.focus();</script></body></html>`;
}

function renderCreateFileTableV2(copybookUri: vscode.Uri, recordLength: number, encoding: DataEncoding, fieldData: string, nonce: string): string {
  const copybookName = escapeHtml(basename(copybookUri.fsPath));
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>:root{color-scheme:dark}*{box-sizing:border-box}body{height:100vh;display:flex;flex-direction:column;margin:0;padding:18px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}h1{margin:0;font-size:21px}.intro{margin:6px 0 13px;color:var(--vscode-descriptionForeground)}.meta{display:flex;gap:22px;flex-wrap:wrap;padding:9px 11px;margin-bottom:11px;border:1px solid var(--vscode-panel-border);border-radius:6px;background:var(--vscode-sideBar-background);font-size:12px}.meta strong{display:block;color:var(--vscode-descriptionForeground);font-size:10px;text-transform:uppercase}.issues{display:none;margin-bottom:9px;padding:9px;border-left:3px solid var(--vscode-errorForeground);background:var(--vscode-textBlockQuote-background)}.issues.show{display:block}.table-wrap{flex:1;min-height:140px;overflow:auto;border:1px solid var(--vscode-panel-border);border-radius:6px}table{border-collapse:separate;border-spacing:0;min-width:max-content;width:100%}th{position:sticky;top:0;z-index:1;padding:8px;background:var(--vscode-editorGroupHeader-tabsBackground);border-bottom:1px solid var(--vscode-panel-border);text-align:left;white-space:nowrap;font-size:12px}th small{display:block;margin-top:3px;color:var(--vscode-descriptionForeground);font-weight:400;font-size:10px}td{padding:4px 6px;border-bottom:1px solid var(--vscode-panel-border)}td:first-child,th:first-child{position:sticky;left:0;z-index:2;min-width:42px;text-align:right;background:var(--vscode-editorGroupHeader-tabsBackground)}input{min-width:132px;width:100%;padding:6px;border:1px solid var(--vscode-input-border);border-radius:3px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);font:inherit}.actions{display:flex;align-items:center;gap:8px;padding-top:12px}button{padding:8px 11px;border:1px solid var(--vscode-button-border,transparent);border-radius:4px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);font:inherit;cursor:pointer}button.secondary{color:var(--vscode-foreground);background:var(--vscode-input-background);border-color:var(--vscode-input-border)}#count{margin-left:auto;color:var(--vscode-descriptionForeground);font-size:12px}</style></head><body><h1>Crear fichero desde copybook</h1><p class="intro">Añade filas y completa los campos directamente en la tabla.</p><div class="meta"><div><strong>Copybook</strong>${copybookName}</div><div><strong>Longitud</strong>${recordLength} bytes por registro</div><div><strong>Codificación</strong>${escapeHtml(encoding)}</div></div><div id="issues" class="issues"></div><div class="table-wrap"><table><thead id="head"></thead><tbody id="body"></tbody></table></div><div class="actions"><button id="newRow" class="secondary">+ Nueva fila</button><button id="dropRow" class="secondary">Quitar fila</button><button id="commit">Añadir registros</button><button id="undo" class="secondary">Quitar último añadido</button><button id="save" class="secondary">Guardar fichero…</button><span id="count">0 registros preparados</span></div><script nonce="${nonce}">const vscode=acquireVsCodeApi();const fields=${fieldData};const head=document.getElementById('head');const body=document.getElementById('body');const issues=document.getElementById('issues');let rows=[fields.map(function(){return ''})];function esc(value){return String(value||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}function render(){head.innerHTML='<tr><th>#</th>'+fields.map(function(field){return '<th>'+esc(field.name)+'<small>'+esc(field.picture)+' · '+esc(field.usage)+'</small></th>'}).join('')+'</tr>';body.innerHTML=rows.map(function(values,row){return '<tr><td>'+(row+1)+'</td>'+values.map(function(value,column){return '<td><input data-row="'+row+'" data-column="'+column+'" value="'+esc(value)+'"></td>'}).join('')+'</tr>'}).join('');Array.prototype.forEach.call(body.querySelectorAll('input'),function(input){input.addEventListener('input',function(event){rows[Number(event.target.dataset.row)][Number(event.target.dataset.column)]=event.target.value})})}function setCount(count){document.getElementById('count').textContent=count+' registro(s) preparado(s)'}document.getElementById('newRow').addEventListener('click',function(){rows.push(fields.map(function(){return ''}));render()});document.getElementById('dropRow').addEventListener('click',function(){if(rows.length>1){rows.pop();render()}});document.getElementById('commit').addEventListener('click',function(){vscode.postMessage({command:'addRecords',records:rows})});document.getElementById('undo').addEventListener('click',function(){vscode.postMessage({command:'removeLast'})});document.getElementById('save').addEventListener('click',function(){vscode.postMessage({command:'saveFile'})});window.addEventListener('message',function(event){const data=event.data||{};if(data.command==='added'){rows=[fields.map(function(){return ''})];render();setCount(data.count);issues.className='issues'}else if(data.command==='count'){setCount(data.count)}else if(data.command==='issues'){issues.innerHTML='<strong>Revisa estos campos:</strong><ul>'+data.issues.map(function(issue){return '<li>'+esc(issue.field)+': '+esc(issue.message)+'</li>'}).join('')+'</ul>';issues.className='issues show'}else if(data.command==='saved'){rows=[fields.map(function(){return ''})];render();setCount(0);issues.className='issues'}});render();</script></body></html>`;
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
  const decoded = records.map(record => decodeRecord(record, fields, dataEncoding));
  const panel = vscode.window.createWebviewPanel('recordEditorStructuredPreview', 'Record Editor: Datos interpretados', vscode.ViewColumn.Beside, { enableScripts: true });
  const headers = decoded[0]?.map(value => `<th>${escapeHtml(value.field)}</th>`).join('') ?? '';
  panel.webview.html = `<!doctype html><html><body><h2>Datos interpretados</h2><p>Fichero: ${escapeHtml(dataUri.fsPath)} | Copybook: ${escapeHtml(copybook[0].fsPath)} | Longitud: ${recordLength}</p><button id="validate">Validar cambios</button><button id="save">Guardar cambios</button><span id="status"></span><div id="issues"></div><table border="1" cellpadding="5"><thead><tr><th>#</th>${headers}</tr></thead><tbody>${decoded.map((row, index) => `<tr data-row="${index}"><td>${index + 1}</td>${row.map(value => `<td title="${escapeHtml(value.usage)}"><input value="${escapeHtml(value.value)}"></td>`).join('')}</tr>`).join('') || '<tr><td>No se encontraron registros.</td></tr>'}</tbody></table><script>const vscode=acquireVsCodeApi();const dirty=new Set();const collect=()=>[...dirty].map(index=>{const row=document.querySelector('tr[data-row="'+index+'"]');return {row:index,values:[...row.querySelectorAll('input')].map(input=>input.value)};});document.querySelectorAll('tr[data-row]').forEach(row=>row.querySelectorAll('input').forEach(input=>input.addEventListener('input',()=>{dirty.add(Number(row.dataset.row));row.style.background='#493c16';document.getElementById('status').textContent=' Cambios pendientes: '+dirty.size;})));document.getElementById('validate').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'validateRecords',records});});document.getElementById('save').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'saveRecords',records});});window.addEventListener('message',event=>{document.getElementById('issues').innerHTML=event.data.issues?.length?'<ul>'+event.data.issues.map(issue=>'<li>Registro '+(issue.row+1)+', '+issue.field+': '+issue.message+'</li>').join('')+'</ul>':'<p>Validación correcta.</p>';});</script></body></html>`;
  panel.webview.html = renderStructuredPanel(dataUri.fsPath, copybook[0].fsPath, recordLength, headers, decoded);
  panel.webview.html = renderStructuredPanelV2(dataUri.fsPath, copybook[0].fsPath, recordLength, decoded, fields, maxRecords);
  panel.webview.html = renderStructuredPanelV3(dataUri.fsPath, copybook[0].fsPath, recordLength, decoded, fields, maxRecords, totalRecords);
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
      const issues: RecordProblem[] = [];
      for (const change of message.records) {
        for (const issue of validateRecordValues(fields, change.values, dataEncoding)) {
          const fieldIndex = fieldIndexForName(fields, issue.field);
          issues.push({ row: Number(change.row), field: issue.field, fieldIndex, message: issue.message, severity: issue.severity ?? 'error' });
        }
      }
      publishProblems(dataUri, copybookUri, fields, message.records.map((change: { row: number }) => Number(change.row)), issues);
      if (message.command === 'validateRecords' || issues.length) {
        panel.webview.postMessage({ issues });
        if (issues.length) vscode.window.showWarningMessage(`Se encontraron ${issues.length} error(es) de validación.`);
        else vscode.window.showInformationMessage('Los cambios son válidos.');
        if (message.command === 'validateRecords' || issues.length) return;
      }
      const original = await vscode.workspace.fs.readFile(dataUri);
      const current = splitRecords(original, recordLength, Number.MAX_SAFE_INTEGER);
      let output = original;
      for (const change of message.records) {
        if (change.isNew) continue;
        const row = Number(change.row);
        if (!current[row]) throw new Error(`Registro ${row + 1} no encontrado.`);
        const edited = encodeRecord(current[row], fields, change.values, dataEncoding);
        output = replaceRecord(output, recordLength, row, edited);
      }
      const newRecords = message.records.filter((change: { isNew?: boolean }) => change.isNew);
      if (newRecords.length) {
        const separator = delimiterLength === 2 ? Buffer.from([0x0d, 0x0a]) : delimiterLength === 1 ? Buffer.from([0x0a]) : Buffer.alloc(0);
        const additions = newRecords.map((change: { values: string[] }) => Buffer.concat([Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, change.values, dataEncoding)), separator]));
        output = Buffer.concat([Buffer.from(output), ...additions]);
      }
      await vscode.workspace.fs.writeFile(vscode.Uri.file(`${dataUri.fsPath}.bak`), original);
      await vscode.workspace.fs.writeFile(dataUri, output);
      totalRecords += newRecords.length;
      panel.webview.postMessage({ saved: true, added: newRecords.length, total: totalRecords });
      vscode.window.showInformationMessage(`${message.records.length} registro(s) guardado(s).`);
    } catch (error) {
      vscode.window.showErrorMessage(`No se pudo guardar el registro: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

function renderStructuredPanelV2(file: string, copybook: string, recordLength: number, decoded: Array<Array<{ field: string; value: string; usage: string }>>, fields: ReturnType<typeof parseCopybook>, pageSize: number): string {
  const data = JSON.stringify(decoded).replace(/</g, '\\u003c');
  const names = JSON.stringify(decoded[0]?.map(value => value.field) ?? []);
  const errors = JSON.stringify(decoded.map(row => validateRecordValues(fields, row.map(value => value.value))));
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    :root{color-scheme:dark}*{box-sizing:border-box}body{padding:18px 22px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);overflow:hidden}h1{font-size:20px;margin:0 0 4px;font-weight:600}.subtitle{color:var(--vscode-descriptionForeground);font-size:12px;margin-bottom:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.toolbar{display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:10px 12px;background:var(--vscode-sideBar-background);border:1px solid var(--vscode-panel-border);border-radius:6px;margin-bottom:10px}.button{border:1px solid var(--vscode-button-border,transparent);border-radius:4px;padding:6px 12px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer}.button:hover{background:var(--vscode-button-hoverBackground)}.secondary,select,input[type=search],input[type=number]{color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);border-radius:3px;padding:6px 8px}.status{margin-left:auto;color:var(--vscode-descriptionForeground);font-size:12px}.issues{display:none;margin:0 0 10px;padding:8px 12px;border-left:3px solid var(--vscode-editorWarning-foreground);background:var(--vscode-textBlockQuote-background);max-height:100px;overflow:auto}.issues.visible{display:block}.issues ul{margin:0;padding-left:20px}.table-wrap{height:calc(100vh - 225px);overflow:auto;border:1px solid var(--vscode-panel-border);border-radius:6px}table{border-collapse:separate;border-spacing:0;min-width:max-content;width:100%}th{position:sticky;top:0;z-index:2;background:var(--vscode-editorGroupHeader-tabsBackground);font-weight:600;text-align:left;white-space:nowrap;padding:9px 10px;border-bottom:1px solid var(--vscode-panel-border)}td{padding:4px 6px;border-bottom:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background)}tr:hover td{background:var(--vscode-list-hoverBackground)}tr.dirty td{background:color-mix(in srgb,var(--vscode-editorWarning-foreground) 12%,var(--vscode-editor-background))}.row-number{position:sticky;left:0;z-index:1;text-align:right;min-width:42px;color:var(--vscode-descriptionForeground);background:var(--vscode-editorGroupHeader-tabsBackground)}.pin-2 th:nth-child(2),.pin-2 td:nth-child(2),.pin-3 th:nth-child(2),.pin-3 td:nth-child(2){position:sticky;left:42px;z-index:1;background:var(--vscode-editor-background)}.pin-3 th:nth-child(3),.pin-3 td:nth-child(3){position:sticky;left:190px;z-index:1;background:var(--vscode-editor-background)}td input{min-width:125px;width:100%;padding:6px 8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);border-radius:3px;outline:none;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size)}td input:focus{border-color:var(--vscode-focusBorder);box-shadow:0 0 0 1px var(--vscode-focusBorder)}.pager{display:flex;align-items:center;gap:8px;margin-top:9px;color:var(--vscode-descriptionForeground)}#columns{display:none;position:absolute;z-index:5;margin-top:4px;padding:10px;background:var(--vscode-menu-background);border:1px solid var(--vscode-menu-border);box-shadow:0 4px 12px #0008;max-height:260px;overflow:auto}.columns-open{display:block!important}.columns-label{display:block;padding:3px 0;white-space:nowrap}
  </style></head><body><h1>Datos interpretados</h1><div class="subtitle" title="${escapeHtml(file)}">${escapeHtml(file)} · Copybook: ${escapeHtml(copybook)} · Longitud: ${recordLength} · Registros: ${decoded.length}</div><div class="toolbar"><input id="search" type="search" placeholder="Buscar campo o valor..." style="min-width:220px"><select id="field"><option value="-1">Todos los campos</option></select><label><input id="onlyErrors" type="checkbox"> Solo errores</label><button class="button secondary" id="columnsButton">Columnas</button><button class="button secondary" id="validate">✓ Validar</button><button class="button" id="save">Guardar cambios</button><span class="status" id="status">Sin cambios pendientes</span><div id="columns"></div></div><div class="issues" id="issues"></div><div class="table-wrap"><table id="grid" class="pin-1"><thead id="head"></thead><tbody id="body"></tbody></table></div><div class="pager"><button class="button secondary" id="prev">‹ Anterior</button><span id="pageInfo"></span><button class="button secondary" id="next">Siguiente ›</button><span>Ir a registro:</span><input id="goto" type="number" min="1" value="1" style="width:80px"><button class="button secondary" id="go">Ir</button><span>Fijar:</span><select id="pin"><option value="1">número</option><option value="2">número + 1ª columna</option><option value="3">número + 2 columnas</option></select></div><script>const vscode=acquireVsCodeApi();const data=${data};const names=${names};const recordErrors=${errors};const size=${pageSize};const dirty=new Map();const visible=new Set(names.map((_,i)=>i));let page=0;let query='';let field=-1;let onlyErrors=false;const h=value=>String(value??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');function matches(index){const values=data[index].map(v=>v.value);if(onlyErrors&&!recordErrors[index].length)return false;if(!query)return true;return field<0?values.some(v=>String(v).toLowerCase().includes(query)):String(values[field]??'').toLowerCase().includes(query);}function filtered(){return data.map((_,i)=>i).filter(matches)}function collect(){return [...dirty].map(([row,values])=>({row,values}))}function render(){const ids=filtered();const pages=Math.max(1,Math.ceil(ids.length/size));page=Math.min(page,pages-1);const shown=ids.slice(page*size,(page+1)*size);document.getElementById('head').innerHTML='<tr><th>#</th>'+names.map((name,i)=>visible.has(i)?'<th>'+h(name)+'</th>':'').join('')+'</tr>';document.getElementById('body').innerHTML=shown.map(index=>{const values=dirty.get(index)||data[index].map(v=>v.value);return '<tr data-row="'+index+'" class="'+(dirty.has(index)?'dirty':'')+'"><td class="row-number">'+(index+1)+'</td>'+values.map((value,i)=>visible.has(i)?'<td><input data-field="'+i+'" value="'+h(value)+'" title="'+h(data[index][i].usage)+'"></td>':'').join('')+'</tr>'}).join('')||'<tr><td>No hay registros para los filtros actuales.</td></tr>';document.querySelectorAll('tr[data-row] input').forEach(input=>input.addEventListener('input',event=>{const row=Number(event.target.closest('tr').dataset.row);const values=dirty.get(row)||data[row].map(v=>v.value);values[Number(event.target.dataset.field)]=event.target.value;dirty.set(row,values);event.target.closest('tr').classList.add('dirty');document.getElementById('status').textContent='Cambios pendientes: '+dirty.size;}));document.getElementById('pageInfo').textContent='Página '+(page+1)+' de '+pages+' · '+ids.length+' registro(s)';document.getElementById('prev').disabled=page===0;document.getElementById('next').disabled=page>=pages-1}function showIssues(list){const box=document.getElementById('issues');box.innerHTML=list.length?'<strong>Revisa estos campos:</strong><ul>'+list.map(issue=>'<li>Registro '+(issue.row+1)+', '+issue.field+': '+issue.message+'</li>').join('')+'</ul>':'<span>✓ Validación correcta</span>';box.classList.add('visible')}names.forEach((name,i)=>{document.getElementById('field').insertAdjacentHTML('beforeend','<option value="'+i+'">'+h(name)+'</option>');document.getElementById('columns').insertAdjacentHTML('beforeend','<label class="columns-label"><input type="checkbox" data-column="'+i+'" checked> '+h(name)+'</label>')});document.getElementById('search').addEventListener('input',e=>{query=e.target.value.toLowerCase();page=0;render()});document.getElementById('field').addEventListener('change',e=>{field=Number(e.target.value);page=0;render()});document.getElementById('onlyErrors').addEventListener('change',e=>{onlyErrors=e.target.checked;page=0;render()});document.getElementById('prev').addEventListener('click',()=>{page--;render()});document.getElementById('next').addEventListener('click',()=>{page++;render()});document.getElementById('go').addEventListener('click',()=>{const n=Math.max(1,Number(document.getElementById('goto').value)||1);const ids=filtered();const position=ids.indexOf(n-1);if(position>=0){page=Math.floor(position/size);render()}else{page=Math.floor((n-1)/size);render()}});document.getElementById('pin').addEventListener('change',e=>document.getElementById('grid').className='pin-'+e.target.value);document.getElementById('columnsButton').addEventListener('click',()=>document.getElementById('columns').classList.toggle('columns-open'));document.getElementById('columns').addEventListener('change',e=>{if(e.target.dataset.column!==undefined){const i=Number(e.target.dataset.column);e.target.checked?visible.add(i):visible.delete(i);render()}});document.getElementById('validate').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'validateRecords',records});});document.getElementById('save').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'saveRecords',records});});window.addEventListener('message',event=>showIssues(event.data.issues||[]));render();</script></body></html>`;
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

function renderStructuredPanelV4(file: string, copybook: string, recordLength: number, initialRows: Array<Array<{ field: string; value: string; usage: string; raw?: string }>>, fields: ReturnType<typeof parseCopybook>, pageSize: number, totalRecords: number, initialStart = 0, initialFieldIndex?: number, initialFocusRow?: number): string {
  const metadata = JSON.stringify(fields.map(field => ({ name: field.name, picture: field.picture ?? '', usage: field.usage, start: field.start + 1, end: field.start + field.length, physical: field.length, logical: field.logicalLength })));
  const focus = JSON.stringify(initialFieldIndex === undefined || initialFocusRow === undefined ? undefined : { row: initialFocusRow, fieldIndex: initialFieldIndex });
  const dataName = basename(file);
  const copybookName = basename(copybook.split(' | ', 1)[0]);
  const html = renderStructuredPanelV3(file, copybook, recordLength, initialRows, fields, pageSize, totalRecords, initialStart);
  const enhanced = html
    .replace(',start=0,query=', `,rowNumbers=${JSON.stringify(initialRows.map((_, index) => initialStart + index))},start=${initialStart},viewTotal=${totalRecords},query=`)
    .replace('const filtered=()=>rows.map((_,i)=>i).filter(i=>{', 'let sortCriteria=[];const filtered=()=>rows.map((_,i)=>i).filter(i=>{')
    .replace('El orden se aplica a la vista cargada.', 'El orden se aplica a todos los registros del fichero.')
    .replace('const global=start+i', 'const global=rowNumbers[i]')
    .replace('start=Math.max(0,Math.min(Math.floor(next/size)*size,total-size))', 'start=Math.max(0,Math.min(Math.floor(next/size)*size,Math.max(0,viewTotal-size)))')
    .replace('start+size>=total', 'start+size>=viewTotal')
    .replace('const global=Number(e.target.closest(\'tr\').dataset.row),local=global-start,vals=dirty.get(global)||rows[local].map(v=>v.value)', 'const global=Number(e.target.closest(\'tr\').dataset.row),local=rowNumbers.indexOf(global),vals=dirty.get(global)||rows[local].map(v=>v.value)')
    .replace("document.getElementById('pageInfo').textContent='Registros '+(start+1)+'-'+Math.min(start+rows.length,total)+' de '+total", "document.getElementById('pageInfo').textContent='Registros '+(start+1)+'-'+Math.min(start+rows.length,viewTotal)+' de '+viewTotal")
    .replace("if(e.data.command==='pageData'){start=e.data.start;rows=e.data.rows;render()}", "if(e.data.command==='pageData'){start=e.data.start;viewTotal=e.data.total??total;rowNumbers=e.data.rowNumbers??rowNumbers;rows=e.data.rows;render()}")
    .replace('</style>', '.file-header{display:flex;align-items:stretch;gap:10px;flex:0 0 auto;margin:0 0 14px;padding:10px 12px;border:1px solid var(--vscode-panel-border);border-radius:8px;background:linear-gradient(135deg,var(--vscode-sideBar-background),var(--vscode-editor-background))}.file-title{display:flex;flex-direction:column;justify-content:center;min-width:190px;max-width:260px;padding-right:12px;border-right:1px solid var(--vscode-panel-border)}.file-title strong{font-size:15px;color:var(--vscode-foreground);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.file-title span{margin-top:3px;color:var(--vscode-descriptionForeground);font-size:11px}.file-meta{display:grid;grid-template-columns:minmax(180px,2fr) minmax(150px,1fr) minmax(110px,.7fr) minmax(110px,.7fr);gap:8px;min-width:0;flex:1}.meta-card{min-width:0;padding:3px 8px;border-left:2px solid var(--vscode-focusBorder)}.meta-label{display:block;margin-bottom:3px;color:var(--vscode-descriptionForeground);font-size:10px;text-transform:uppercase;letter-spacing:.04em}.meta-value{display:block;color:var(--vscode-foreground);font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta-path{font-family:var(--vscode-editor-font-family);font-size:11px}@media(max-width:850px){.file-header{flex-wrap:wrap}.file-title{max-width:none;width:100%;padding:0 0 8px;border-right:0;border-bottom:1px solid var(--vscode-panel-border)}.file-meta{grid-template-columns:repeat(2,minmax(140px,1fr))}}@media(max-width:520px){.file-meta{grid-template-columns:1fr}.meta-value{white-space:normal;overflow-wrap:anywhere}}</style>')
    .replace(`<div class="subtitle" title="${escapeHtml(file)}">${escapeHtml(file)} · Copybook: ${escapeHtml(copybook)} · Longitud: ${recordLength} · Registros: ${totalRecords}</div>`, `<div class="file-header"><div class="file-title"><strong>Datos interpretados</strong><span>${escapeHtml(dataName)}</span></div><div class="file-meta"><div class="meta-card"><span class="meta-label">Fichero de datos</span><span class="meta-value">${escapeHtml(dataName)}</span></div><div class="meta-card"><span class="meta-label">Copybook</span><span class="meta-value">${escapeHtml(copybookName)}</span></div><div class="meta-card"><span class="meta-label">Longitud</span><span class="meta-value">${recordLength} bytes</span></div><div class="meta-card"><span class="meta-label">Registros</span><span class="meta-value">${totalRecords.toLocaleString()}</span></div></div></div>`)
    .replace("const filtered=()=>rows.map((_,i)=>i).filter(i=>{const global=start+i;if(onlyErrors&&!errorRows.has(global))return false;if(!query)return true;const vals=rows[i].map(v=>String(v.value).toLowerCase());return field<0?vals.some(v=>v.includes(query)):vals[field]?.includes(query)});", "let sortCriteria=[];const compareSortValues=(left,right)=>{for(const criterion of sortCriteria){const a=String(rows[left]?.[criterion.field]?.value??'').trim(),b=String(rows[right]?.[criterion.field]?.value??'').trim(),numericA=/^[+-]?(?:\\d+(?:[.,]\\d+)?|\\d*[.,]\\d+)$/.test(a),numericB=/^[+-]?(?:\\d+(?:[.,]\\d+)?|\\d*[.,]\\d+)$/.test(b);let comparison;if(numericA&&numericB)comparison=Number(a.replace(',', '.'))-Number(b.replace(',', '.'));else comparison=a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'});if(comparison)return criterion.direction*comparison}return left-right};const filtered=()=>rows.map((_,i)=>i).filter(i=>{const global=start+i;if(onlyErrors&&!errorRows.has(global))return false;if(!query)return true;const vals=rows[i].map(v=>String(v.value).toLowerCase());return field<0?vals.some(v=>v.includes(query)):vals[field]?.includes(query)}).sort(compareSortValues);")
    .replace('<button class="button secondary" id="validate"', '<button class="button secondary" id="globalSearch">Buscar archivo</button><button class="button secondary" id="validate"')
    .replace('<button class="button" id="save">Guardar cambios</button>', '<button class="button secondary" id="addRow">Nuevo registro</button><button class="button" id="save">Guardar cambios</button>')
    .replace('placeholder="Buscar en la página..."', 'placeholder="Buscar en todo el fichero..."')
    .replace('</style>', '#field,#globalSearch{display:none!important}</style>')
    .replace('${totalRecords.toLocaleString()}', totalRecords.toLocaleString())
    .replace('const newRows=[];', 'let savedTotal=total;const newRows=[];')
    .replace('const physicalRow=total+index', 'const physicalRow=savedTotal+index')
    .replace('row:total+index', 'row:savedTotal+index')
    .replace('</style>', '.query-summary{display:flex;align-items:center;gap:10px;min-height:30px;margin:0 0 8px;padding:6px 10px;border:1px solid var(--vscode-panel-border);border-radius:5px;color:var(--vscode-descriptionForeground);font-size:12px;background:var(--vscode-sideBar-background)}.query-summary strong{color:var(--vscode-foreground)}.query-summary .query-state{flex:1}.query-summary button{width:auto;padding:4px 8px}.active-criteria{display:flex;flex-wrap:wrap;gap:5px;margin:0 0 9px}.criteria-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 7px;border:1px solid var(--vscode-focusBorder);border-radius:12px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-size:11px}.criteria-chip.sort{border-color:var(--vscode-charts-blue)}.criteria-empty{color:var(--vscode-descriptionForeground);font-size:11px}</style>')
    .replace('</style>', '.query-summary,.active-criteria{display:none!important}</style>')
    .replace('</style>', 'tr.new-row td{background:color-mix(in srgb,var(--vscode-charts-green) 12%,var(--vscode-editor-background))}.new-row .row-number{color:var(--vscode-charts-green)}.new-row-label{color:var(--vscode-charts-green);font-size:10px;margin-left:5px}</style>')
    .replace('</style>', 'td.cell-range{background:var(--vscode-list-activeSelectionBackground)!important}td.cell-range input{color:var(--vscode-list-activeSelectionForeground)!important;background:var(--vscode-list-activeSelectionBackground)!important;border-color:var(--vscode-list-activeSelectionForeground)!important;box-shadow:inset 0 0 0 1px var(--vscode-list-activeSelectionForeground)}.grid-context{position:fixed;z-index:50;display:none;min-width:142px;padding:5px;background:var(--vscode-menu-background);border:1px solid var(--vscode-menu-border);box-shadow:0 5px 16px #0008}.grid-context.open{display:block}.grid-context button{width:100%;padding:7px 10px;border:0;text-align:left;color:var(--vscode-menu-foreground);background:transparent;font:inherit;cursor:pointer}.grid-context button:hover{background:var(--vscode-menu-selectionBackground);color:var(--vscode-menu-selectionForeground)}</style>')
    .replace('<div class="issues" id="issues">', '<div class="query-summary"><span id="queryState" class="query-state"><strong>Vista completa</strong> · ${totalRecords.toLocaleString()} registros</span><button class="button secondary" id="resetView">Restablecer vista</button></div><div id="activeCriteria" class="active-criteria"></div><div class="issues" id="issues">')
     .replace('<select id="filterMode"', '<button class="button secondary" id="filterButton">Filtros</button><select id="filterMode"')
     .replace('</style>', '.filter-modal{display:none;position:fixed;inset:0;z-index:20;padding:20px;background:var(--vscode-editor-background);color:var(--vscode-foreground)}.filter-modal.open{display:block}.filter-modal h2{margin:0 0 5px;font-size:18px}.filter-modal .filter-subtitle{margin:0 0 14px;color:var(--vscode-descriptionForeground)}.filter-layout{display:grid;grid-template-columns:220px 1fr;gap:14px;height:calc(100vh - 145px)}.filter-fields,.filter-rules{min-height:0;overflow:auto;padding:10px;border:1px solid var(--vscode-panel-border);border-radius:5px;background:var(--vscode-sideBar-background)}.filter-fields h3,.filter-rules h3{margin:0 0 8px;font-size:12px}.filter-field{display:flex;align-items:center;gap:7px;padding:4px 0;font-size:12px}.filter-field label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.filter-rule{display:grid;grid-template-columns:28px minmax(130px,1fr) 92px minmax(100px,1fr) 28px;gap:6px;align-items:center;margin-bottom:6px}.filter-rule select,.filter-rule input{min-width:0;width:100%;padding:5px 6px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);border-radius:3px}.filter-rule .and{font-size:11px;color:var(--vscode-descriptionForeground)}.filter-rule .ignore{display:flex;align-items:center;justify-content:center}.filter-rule .remove{padding:3px;color:var(--vscode-descriptionForeground);background:transparent;border:0}.filter-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}.filter-actions button{width:auto}.filter-add{margin-top:6px;width:auto}.sort-menu{display:none!important}.sort-rule{display:grid;grid-template-columns:32px minmax(180px,1fr) 110px 32px;gap:8px;align-items:center;margin-bottom:7px}.sort-rule select{min-width:0;width:100%;padding:6px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);border-radius:3px}.sort-rule .priority{color:var(--vscode-descriptionForeground);font-size:11px}.sort-rule .ascending{display:flex;align-items:center;gap:5px;white-space:nowrap}.sort-rule .remove{padding:3px;color:var(--vscode-descriptionForeground);background:transparent;border:0}@media(max-width:700px){.filter-layout{grid-template-columns:1fr}.filter-fields{max-height:180px}.filter-rule{grid-template-columns:28px 1fr 90px 1fr 28px}.sort-rule{grid-template-columns:28px 1fr 95px 28px}} </style>')
    .replace('<div class="column-picker">', '<select id="filterMode" title="Condición del filtro"><option value="contains">Contiene</option><option value="equals">Es igual a</option><option value="starts">Empieza por</option><option value="empty">Está vacío</option><option value="numeric">Es numérico</option></select><button class="button secondary" id="clearFilters">Limpiar</button><div class="sort-picker"><button class="button secondary" id="sortButton">Ordenar</button><div id="sortCriteria" class="sort-menu"></div></div><div class="column-picker">')
     .replace('<select id="filterMode" title=', '<button class="button secondary" id="filterButton">Filtros</button><select id="filterMode" title=')
     .replace('</style>', '#filterMode{display:none}</style>')
     .replace("let filterMode='contains',sortCriteria=[];", "let filterMode='contains',sortCriteria=[],filterRules=[];const matchesRule=(value,rule)=>{const raw=String(value??'').trim(),target=String(rule.value??'').trim(),text=rule.ignoreCase?raw.toLowerCase():raw,expected=rule.ignoreCase?target.toLowerCase():target;if(rule.operator==='empty')return !text;if(rule.operator==='numeric')return /^[+-]?(?:\\d+(?:[.,]\\d+)?|\\d*[.,]\\d+)$/.test(text.replace(/\\s/g,''));if(rule.operator==='equals')return text===expected;if(rule.operator==='starts')return text.startsWith(expected);return text.includes(expected)};")
     .replace("return field<0?vals.some(valueMatches):valueMatches(vals[field])", "return filterRules.length?filterRules.every(rule=>matchesRule(vals[rule.field],rule)):(field<0?vals.some(valueMatches):valueMatches(vals[field]))")
    .replace('</style>', '.inspector{display:grid;grid-template-columns:repeat(5,minmax(120px,1fr));gap:8px;padding:10px 12px;margin-bottom:10px;border:1px solid var(--vscode-panel-border);border-radius:6px;background:var(--vscode-sideBar-background);min-height:58px}.inspector .label{color:var(--vscode-descriptionForeground);font-size:11px;margin-bottom:3px}.inspector .value{font-family:var(--vscode-editor-font-family);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.inspector-empty{grid-column:1/-1;color:var(--vscode-descriptionForeground);align-self:center}.inspector-error{color:var(--vscode-errorForeground)}.inspector-ok{color:var(--vscode-testing-iconPassed)}.inspector-edit{color:var(--vscode-editorWarning-foreground)}.sort-picker{position:relative}.sort-menu{display:none;position:absolute;z-index:12;top:calc(100% + 5px);left:0;min-width:310px;max-width:calc(100vw - 32px);padding:9px;background:var(--vscode-menu-background);border:1px solid var(--vscode-menu-border);box-shadow:0 5px 14px #0008}.sort-menu.open{display:block}.sort-menu:empty::before{content:"Sin criterios de orden";color:var(--vscode-descriptionForeground)}.sort-criterion{display:flex;align-items:center;gap:4px;padding:4px 0}.sort-criterion select:first-child{flex:1;min-width:0}.sort-criterion select{padding:4px 6px}.sort-add{width:100%;margin-top:7px}.sort-remove{padding:2px 6px!important;line-height:18px;background:transparent!important;color:var(--vscode-descriptionForeground)!important}td input.field-error{border-color:var(--vscode-errorForeground)!important;box-shadow:0 0 0 1px var(--vscode-errorForeground)}td input.field-warning{border-color:var(--vscode-editorWarning-foreground)!important;box-shadow:0 0 0 1px var(--vscode-editorWarning-foreground)}@media(max-width:900px){.inspector{grid-template-columns:repeat(3,minmax(120px,1fr))}}@media(max-width:620px){.inspector{grid-template-columns:repeat(2,minmax(120px,1fr))}.inspector .value{white-space:normal;overflow-wrap:anywhere}.sort-menu{left:auto;right:0}} </style>')
    .replace('<div class="table-wrap">', '<div id="inspector" class="inspector"><div class="inspector-empty">Selecciona una celda para inspeccionar el campo.</div></div><div class="table-wrap">')
    .replace('const vscode=acquireVsCodeApi(),names=', `let filterMode='contains',filterRules=[];const fieldMeta=${metadata};const fieldIssues=new Map();const hexValue=value=>Array.from(String(value??'')).map(char=>char.charCodeAt(0).toString(16).padStart(2,'0').toUpperCase()).join(' ');function inspectCell(global,fieldIndex){const local=rowNumbers.indexOf(global);if(local<0||!rows[local]||!fieldMeta[fieldIndex])return;const meta=fieldMeta[fieldIndex],entry=rows[local][fieldIndex],edited=dirty.get(global)?.[fieldIndex]??entry.value,issue=fieldIssues.get(global+':'+meta.name),inspector=document.getElementById('inspector');if(!inspector)return;inspector.innerHTML='<div><div class="label">Campo</div><div class="value">'+h(meta.name)+'</div></div><div><div class="label">PIC / USAGE</div><div class="value">'+h(meta.picture)+' / '+h(meta.usage)+'</div></div><div><div class="label">Posicion / longitud</div><div class="value">'+meta.start+'-'+meta.end+' | fisica '+meta.physical+' | logica '+meta.logical+'</div></div><div><div class="label">Original - editado</div><div class="value">'+h(entry.value)+' -&gt; '+h(edited)+'</div></div><div><div class="label">Bytes / estado</div><div class="value">'+h(hexValue(entry.raw||entry.value))+' | <span class="'+(issue?'inspector-error':'inspector-ok')+'">'+(issue?h(issue.message):'Sin errores detectados')+'</span></div></div>';}const vscode=acquireVsCodeApi(),names=`)
    .replace('render();</script>', `const decorateFields=()=>document.querySelectorAll('tr[data-row] input[data-field]').forEach(input=>{const row=input.closest('tr[data-row]'),fieldIndex=Number(input.dataset.field),issue=row&&fieldIssues.get(row.dataset.row+':'+names[fieldIndex]);input.classList.toggle('field-error',!!issue&&issue.severity!=='warning');input.classList.toggle('field-warning',!!issue&&issue.severity==='warning');if(issue)input.title=issue.message});const inspectFromEvent=event=>{const element=event&&event.target;const input=element&&typeof element.closest==='function'?element.closest('input[data-field]'):null;const row=input&&input.closest('tr[data-row]');if(input&&row)inspectCell(Number(row.dataset.row),Number(input.dataset.field))};const inspectActive=()=>inspectFromEvent({target:document.activeElement});document.addEventListener('focusin',inspectFromEvent,true);document.addEventListener('click',inspectFromEvent,true);document.addEventListener('keydown',event=>{if(event.key==='Tab')setTimeout(inspectActive,0)},true);window.addEventListener('message',event=>{if(event.data.issues){fieldIssues.clear();event.data.issues.forEach(issue=>fieldIssues.set(issue.row+':'+issue.field,issue));decorateFields();}});render();const initialFocus=${focus};if(initialFocus)setTimeout(()=>{const selector='tr[data-row="'+initialFocus.row+'"] input[data-field="'+initialFocus.fieldIndex+'"]';const input=document.querySelector(selector);if(input){input.focus();inspectCell(initialFocus.row,initialFocus.fieldIndex)}},0);</script>`);
   return enhanced.replace('</body>', `<div id="filterModal" class="filter-modal"><h2>Opciones de filtro</h2><p class="filter-subtitle">Selecciona campos y combina varias condiciones con AND.</p><div class="filter-layout"><section class="filter-fields"><h3>Campos incluidos</h3><button class="button secondary" id="includeAll">Incluir todos</button><button class="button secondary" id="excludeAll">Excluir todos</button><div id="filterFields"></div></section><section class="filter-rules"><h3>Condiciones</h3><div id="filterRules"></div><button class="button secondary filter-add" id="addFilterRule">+ Añadir condición</button></section></div><div class="filter-actions"><button class="button secondary" id="cancelFilters">Cancelar</button><button class="button secondary" id="clearBuilder">Limpiar</button><button class="button secondary" id="saveBuilder">Guardar</button><button class="button secondary" id="loadBuilder">Cargar</button><button class="button" id="applyFilters">Aplicar filtro</button></div></div><div id="sortModal" class="filter-modal"><h2>Opciones de ordenamiento</h2><p class="filter-subtitle">El orden se aplica a la vista cargada. La primera fila tiene mayor prioridad.</p><div class="filter-rules"><h3>Campos de orden</h3><div id="sortBuilderRules"></div><button class="button secondary filter-add" id="addSortBuilderRule">+ Añadir campo</button></div><div class="filter-actions"><button class="button secondary" id="cancelSortBuilder">Cancelar</button><button class="button secondary" id="clearSortBuilder">Limpiar</button><button class="button secondary" id="saveSortBuilder">Guardar</button><button class="button secondary" id="loadSortBuilder">Cargar</button><button class="button" id="applySortBuilder">Ordenar</button></div></div><script>
     const filterModal=document.getElementById('filterModal'),filterButton=document.getElementById('filterButton'),filterFields=document.getElementById('filterFields'),filterRulesBox=document.getElementById('filterRules');let builderRules=[];const filterOperators='<option value="contains">Contiene</option><option value="equals">Es igual a</option><option value="starts">Empieza por</option><option value="empty">Está vacío</option><option value="numeric">Es numérico</option>';const renderBuilder=()=>{filterFields.innerHTML=names.map((name,index)=>'<div class="filter-field"><input type="checkbox" data-include-field="'+index+'" checked><label title="'+h(name)+'">'+h(name)+'</label></div>').join('');filterRulesBox.innerHTML=builderRules.map((rule,index)=>'<div class="filter-rule"><span class="and">'+(index?'And':'')+'</span><select data-rule-field="'+index+'">'+names.map((name,fieldIndex)=>'<option value="'+fieldIndex+'">'+h(name)+'</option>').join('')+'</select><label class="ignore"><input type="checkbox" data-rule-ignore="'+index+'" '+(rule.ignoreCase?'checked':'')+'> Ignorar</label><div><select data-rule-operator="'+index+'">'+filterOperators+'</select><input data-rule-value="'+index+'" placeholder="Valor"></div><button class="remove" data-rule-remove="'+index+'">×</button></div>').join('');builderRules.forEach((rule,index)=>{const fieldControl=filterRulesBox.querySelector('[data-rule-field="'+index+'"]'),operatorControl=filterRulesBox.querySelector('[data-rule-operator="'+index+'"]'),valueControl=filterRulesBox.querySelector('[data-rule-value="'+index+'"]');fieldControl.value=String(rule.field);operatorControl.value=rule.operator;valueControl.value=rule.value;valueControl.disabled=rule.operator==='empty'||rule.operator==='numeric'});};filterButton.addEventListener('click',()=>{filterModal.classList.add('open');if(!builderRules.length)builderRules=[{field:0,operator:'contains',value:'',ignoreCase:true}];renderBuilder()});document.getElementById('cancelFilters').addEventListener('click',()=>filterModal.classList.remove('open'));document.getElementById('includeAll').addEventListener('click',()=>filterFields.querySelectorAll('input').forEach(input=>input.checked=true));document.getElementById('excludeAll').addEventListener('click',()=>filterFields.querySelectorAll('input').forEach(input=>input.checked=false));document.getElementById('addFilterRule').addEventListener('click',()=>{builderRules.push({field:0,operator:'contains',value:'',ignoreCase:true});renderBuilder()});document.getElementById('clearBuilder').addEventListener('click',()=>{builderRules=[];filterRules=[];filterModal.classList.remove('open');render()});filterRulesBox.addEventListener('change',event=>{const target=event.target,index=Number(target.dataset.ruleField??target.dataset.ruleOperator??target.dataset.ruleIgnore);if(target.dataset.ruleField!==undefined)builderRules[index].field=Number(target.value);if(target.dataset.ruleOperator!==undefined){builderRules[index].operator=target.value;renderBuilder()}if(target.dataset.ruleIgnore!==undefined)builderRules[index].ignoreCase=target.checked});filterRulesBox.addEventListener('input',event=>{if(event.target.dataset.ruleValue!==undefined)builderRules[Number(event.target.dataset.ruleValue)].value=event.target.value});filterRulesBox.addEventListener('click',event=>{const button=event.target.closest('[data-rule-remove]');if(button){builderRules.splice(Number(button.dataset.ruleRemove),1);renderBuilder()}});document.getElementById('applyFilters').addEventListener('click',()=>{const included=new Set([...filterFields.querySelectorAll('[data-include-field]:checked')].map(input=>Number(input.dataset.includeField)));filterRules=builderRules.filter(rule=>included.has(rule.field)).map(rule=>({...rule}));field=-1;query='';document.getElementById('search').value='';filterModal.classList.remove('open');render()});
     document.getElementById('saveBuilder').addEventListener('click',()=>{const included=[...filterFields.querySelectorAll('[data-include-field]:checked')].map(input=>Number(input.dataset.includeField));localStorage.setItem('recordEditor.filterBuilder',JSON.stringify({rules:builderRules,included}))});document.getElementById('loadBuilder').addEventListener('click',()=>{try{const saved=JSON.parse(localStorage.getItem('recordEditor.filterBuilder')||'{}');builderRules=Array.isArray(saved.rules)?saved.rules:[];renderBuilder();if(Array.isArray(saved.included))filterFields.querySelectorAll('[data-include-field]').forEach(input=>input.checked=saved.included.includes(Number(input.dataset.includeField)))}catch{vscode.postMessage({command:'showFilterLoadError'})}});
     const filterModeControl=document.getElementById('filterMode'),sortCriteriaControl=document.getElementById('sortCriteria'),sortButton=document.getElementById('sortButton');
    const sortModal=document.getElementById('sortModal'),sortBuilderRules=document.getElementById('sortBuilderRules');let sortDraft=[];
    const renderSortBuilder=()=>{sortBuilderRules.innerHTML=sortDraft.map((rule,index)=>'<div class="sort-rule"><span class="priority">'+(index+1)+'</span><select data-sort-builder-field="'+index+'">'+sortOptions+'</select><label class="ascending"><input type="checkbox" data-sort-builder-ascending="'+index+'" '+(rule.direction===1?'checked':'')+'> Ascending</label><button class="remove" data-sort-builder-remove="'+index+'">×</button></div>').join('');sortDraft.forEach((rule,index)=>{const fieldControl=sortBuilderRules.querySelector('[data-sort-builder-field="'+index+'"]');if(fieldControl)fieldControl.value=String(rule.field)})};
    sortButton.addEventListener('click',()=>{sortModal.classList.add('open');sortDraft=sortCriteria.map(criterion=>({...criterion}));if(!sortDraft.length)sortDraft=[{field:0,direction:1}];renderSortBuilder()});
    document.getElementById('cancelSortBuilder').addEventListener('click',()=>sortModal.classList.remove('open'));
    document.getElementById('addSortBuilderRule').addEventListener('click',()=>{sortDraft.push({field:0,direction:1});renderSortBuilder()});
    sortBuilderRules.addEventListener('change',event=>{const target=event.target,index=Number(target.dataset.sortBuilderField??target.dataset.sortBuilderAscending);if(target.dataset.sortBuilderField!==undefined)sortDraft[index].field=Number(target.value);if(target.dataset.sortBuilderAscending!==undefined)sortDraft[index].direction=target.checked?1:-1});
    sortBuilderRules.addEventListener('click',event=>{const button=event.target.closest('[data-sort-builder-remove]');if(button){sortDraft.splice(Number(button.dataset.sortBuilderRemove),1);renderSortBuilder()}});
    document.getElementById('clearSortBuilder').addEventListener('click',()=>{sortDraft=[];sortCriteria=[];sortModal.classList.remove('open');renderSortCriteria();render()});
    document.getElementById('applySortBuilder').addEventListener('click',()=>{sortCriteria=sortDraft.filter(rule=>Number.isInteger(rule.field)&&rule.field>=0).map(rule=>({...rule}));sortModal.classList.remove('open');renderSortCriteria();render()});
    document.getElementById('saveSortBuilder').addEventListener('click',()=>localStorage.setItem('recordEditor.sortBuilder',JSON.stringify(sortDraft)));
    document.getElementById('loadSortBuilder').addEventListener('click',()=>{try{const saved=JSON.parse(localStorage.getItem('recordEditor.sortBuilder')||'[]');sortDraft=Array.isArray(saved)?saved.filter(rule=>rule&&Number.isInteger(rule.field)):[];renderSortBuilder()}catch{sortDraft=[];renderSortBuilder()}});
    const sortOptions=names.map((name,index)=>'<option value="'+index+'">'+h(name)+'</option>').join('');
    const renderSortCriteria=()=>{sortCriteriaControl.innerHTML=sortCriteria.map((criterion,index)=>'<div class="sort-criterion"><select data-sort-field="'+index+'">'+sortOptions+'</select><select data-sort-direction="'+index+'"><option value="1">Asc</option><option value="-1">Desc</option></select><button class="button secondary sort-remove" data-remove-sort="'+index+'" title="Quitar criterio">×</button></div>').join('')+'<button class="button secondary sort-add" data-add-sort>+ Añadir campo</button>';sortCriteria.forEach((criterion,index)=>{sortCriteriaControl.querySelector('[data-sort-field="'+index+'"]').value=String(criterion.field);sortCriteriaControl.querySelector('[data-sort-direction="'+index+'"]').value=String(criterion.direction)});sortButton.textContent=sortCriteria.length?'Ordenar ('+sortCriteria.length+')':'Ordenar'};
    filterModeControl.addEventListener('change',event=>{filterMode=event.target.value;render()});
    sortButton.addEventListener('click',()=>sortCriteriaControl.classList.toggle('open'));
    sortCriteriaControl.addEventListener('change',event=>{const target=event.target,index=Number(target.dataset.sortField??target.dataset.sortDirection);if(target.dataset.sortField!==undefined)sortCriteria[index].field=Number(target.value);if(target.dataset.sortDirection!==undefined)sortCriteria[index].direction=Number(target.value);render()});
    sortCriteriaControl.addEventListener('click',event=>{const button=event.target.closest('button');if(!button)return;if(button.dataset.addSort!==undefined){const used=new Set(sortCriteria.map(criterion=>criterion.field)),field=names.findIndex((_,index)=>!used.has(index));if(field>=0)sortCriteria.push({field,direction:1})}else if(button.dataset.removeSort!==undefined)sortCriteria.splice(Number(button.dataset.removeSort),1);else return;renderSortCriteria();render()});
    document.getElementById('clearFilters').addEventListener('click',()=>{query='';field=-1;filterMode='contains';sortCriteria=[];document.getElementById('search').value='';document.getElementById('field').value='-1';filterModeControl.value='contains';renderSortCriteria();render()});renderSortCriteria();
    document.getElementById('globalSearch').addEventListener('click',()=>{const query=document.getElementById('search').value.trim(),filterMode=filterModeControl.value;if(query||filterMode==='empty'||filterMode==='numeric')vscode.postMessage({command:'searchRecords',query,fieldIndex:Number(document.getElementById('field').value),filterMode});});
    const requestWholeFile=(queryValue='',fieldIndex=-1,mode='contains')=>vscode.postMessage({command:'queryRecords',query:queryValue,fieldIndex,filterMode:mode,filterRules,sortCriteria,start:0});
    let savedTotal=total;const newRows=[];
    const renderNewRows=()=>{document.querySelectorAll('tr[data-new-row]').forEach(row=>row.remove());const body=document.getElementById('body');if(!body)return;if(newRows.length&&!body.querySelector('tr[data-row]'))body.innerHTML='';newRows.forEach((entry,index)=>{const physicalRow=savedTotal+index;const row=document.createElement('tr');row.dataset.newRow=String(index);row.className='new-row';row.innerHTML='<td class="row-number">'+(physicalRow+1)+'<span class="new-row-label">Nuevo</span></td>'+entry.values.map((value,fieldIndex)=>visible.has(fieldIndex)?'<td><input data-new-field="'+fieldIndex+'" value="'+h(value)+'" title="Nuevo registro"></td>':'').join('');body.insertBefore(row,body.firstChild);row.querySelectorAll('input[data-new-field]').forEach(input=>input.addEventListener('input',event=>{entry.values[Number(event.target.dataset.newField)]=event.target.value;document.getElementById('status').textContent='Cambios pendientes: '+(dirty.size+newRows.length)}))})};
    document.getElementById('addRow').addEventListener('click',()=>{newRows.push({values:names.map(()=>''),isNew:true});renderNewRows();const first=document.querySelector('tr[data-new-row]:first-child input');if(first){first.focus();first.scrollIntoView({block:'center'})}document.getElementById('status').textContent='Nuevo registro pendiente de guardar'});
    const collectAllRecords=()=>collect().concat(newRows.map((entry,index)=>({row:savedTotal+index,values:entry.values,isNew:true})));
    const saveAllRecords=command=>{const records=collectAllRecords();if(records.length)vscode.postMessage({command,records})};
    document.getElementById('validate').addEventListener('click',event=>{event.stopImmediatePropagation();saveAllRecords('validateRecords')},true);
    document.getElementById('save').addEventListener('click',event=>{event.stopImmediatePropagation();saveAllRecords('saveRecords')},true);
    window.addEventListener('message',event=>{if(event.data?.saved){newRows.length=0;dirty.clear();renderNewRows();document.getElementById('status').textContent='Sin cambios pendientes'}});
    window.addEventListener('message',event=>{const data=event.data||{};if(data.command==='insertEditorSelection'){const records=Array.isArray(data.records)?data.records:[];records.forEach(record=>{const values=names.map(()=>''),selected=Array.isArray(record.selectedFields)?record.selectedFields:[];selected.forEach(index=>{if(Number.isInteger(index)&&index>=0&&index<values.length)values[index]=String(record.values?.[index]??'')});newRows.push({values,isNew:true})});renderNewRows();const first=document.querySelector('tr[data-new-row]:first-child input');if(first){first.focus();first.scrollIntoView({block:'center'})}document.getElementById('status').textContent=records.length+' registro(s) insertado(s), pendientes de guardar'}});
    window.addEventListener('message',event=>{if(event.data?.saved){savedTotal=event.data.total??savedTotal;requestWholeFile()}});
    const queryState=document.getElementById('queryState'),activeCriteria=document.getElementById('activeCriteria');if(queryState)queryState.innerHTML='<strong>Vista completa</strong> · '+viewTotal.toLocaleString()+' registros';
    const operatorLabels={contains:'contiene',equals:'igual a',starts:'empieza por',empty:'está vacío',numeric:'es numérico'};
    const renderActiveCriteria=()=>{if(!activeCriteria)return;const filters=filterRules.map(rule=>'<span class="criteria-chip">'+h(names[rule.field]||'Campo')+' '+(operatorLabels[rule.operator]||rule.operator)+(rule.operator==='empty'||rule.operator==='numeric'?'':' '+h(rule.value||''))+'</span>');const sorts=sortCriteria.map((rule,index)=>'<span class="criteria-chip sort">'+(index+1)+'. '+h(names[rule.field]||'Campo')+' '+(rule.direction===1?'↑':'↓')+'</span>');activeCriteria.innerHTML=filters.concat(sorts).join('')||'<span class="criteria-empty">Sin filtros ni ordenamiento activos</span>'};
    const setQueryState=text=>{queryState.textContent=text};
    const runWholeFile=()=>{setQueryState('Procesando todos los registros...');requestWholeFile(document.getElementById('search').value.trim(),-1,filterModeControl.value)};
    renderActiveCriteria();
    document.getElementById('search').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();const searchValue=document.getElementById('search').value.trim();requestWholeFile(searchValue,-1,filterModeControl.value)}});
    document.getElementById('search').addEventListener('keydown',event=>{if(event.key==='Enter')setQueryState('Procesando todos los registros...')});
    document.getElementById('applyFilters').addEventListener('click',()=>{renderActiveCriteria();setQueryState('Procesando todos los registros...');requestWholeFile('',-1,'contains')});
    document.getElementById('applySortBuilder').addEventListener('click',()=>{renderActiveCriteria();setQueryState('Procesando todos los registros...');requestWholeFile(document.getElementById('search').value.trim(),-1,filterModeControl.value)});
    document.getElementById('clearFilters').addEventListener('click',()=>{filterRules=[];sortCriteria=[];renderActiveCriteria();setQueryState('Procesando todos los registros...');requestWholeFile()});
    document.getElementById('resetView')?.addEventListener('click',()=>{document.getElementById('search').value='';filterRules=[];sortCriteria=[];renderSortCriteria();renderActiveCriteria();setQueryState('Procesando todos los registros...');requestWholeFile()});
    document.getElementById('globalSearch').addEventListener('click',()=>{const searchValue=document.getElementById('search').value.trim(),selectedField=Number(document.getElementById('field').value),mode=filterModeControl.value;if(searchValue||mode==='empty'||mode==='numeric')requestWholeFile(searchValue,selectedField,mode)});
    document.getElementById('issues').addEventListener('click',event=>{const button=event.target.closest('button[data-goto]');if(button)load(Number(button.dataset.goto));});
    window.addEventListener('message',event=>{const data=event.data||{},box=document.getElementById('issues');if(data.command==='pageData'){setQueryState((data.total??viewTotal).toLocaleString()+' registros encontrados');renderActiveCriteria()}if(data.command==='searchResults'){box.innerHTML='<strong>Busqueda global: '+data.results.length+' resultado(s)'+(data.limited?' (limite 500)':'')+'</strong><ul>'+data.results.map(result=>'<li><button class="button secondary" data-goto="'+result.row+'">Registro '+(result.row+1)+'</button> '+h(result.preview)+'</li>').join('')+'</ul>';box.classList.add('visible');}});
    const grid=document.getElementById('grid'),gridSelection={anchor:null,focus:null,dragging:false};
    const cellFromTarget=target=>{const input=target&&target.closest?target.closest('input[data-field]'):null,row=input&&input.closest('tr[data-row]');return input&&row?{row:Number(row.dataset.row),field:Number(input.dataset.field),input}:null};
    const displayedRows=()=>[...document.querySelectorAll('tr[data-row]')];
    const selectedBounds=()=>{if(!gridSelection.anchor||!gridSelection.focus)return null;const displayed=displayedRows(),a=displayed.findIndex(row=>Number(row.dataset.row)===gridSelection.anchor.row),b=displayed.findIndex(row=>Number(row.dataset.row)===gridSelection.focus.row);if(a<0||b<0)return null;return {firstRow:Math.min(a,b),lastRow:Math.max(a,b),firstField:Math.min(gridSelection.anchor.field,gridSelection.focus.field),lastField:Math.max(gridSelection.anchor.field,gridSelection.focus.field)}};
    const paintGridSelection=()=>{const bounds=selectedBounds();document.querySelectorAll('tr[data-row] input[data-field]').forEach(input=>{const cell=cellFromTarget(input),rowIndex=cell?displayedRows().findIndex(row=>Number(row.dataset.row)===cell.row):-1,selected=!!bounds&&rowIndex>=bounds.firstRow&&rowIndex<=bounds.lastRow&&cell.field>=bounds.firstField&&cell.field<=bounds.lastField;input.closest('td').classList.toggle('cell-range',selected)});};
    const selectGridCell=(cell,extend=false)=>{if(!extend||!gridSelection.anchor)gridSelection.anchor={row:cell.row,field:cell.field};gridSelection.focus={row:cell.row,field:cell.field};paintGridSelection()};
    const baseRender=render;render=()=>{baseRender();paintGridSelection()};
    grid.addEventListener('pointerdown',event=>{if(event.button!==0)return;const cell=cellFromTarget(event.target);if(!cell)return;gridSelection.dragging=true;selectGridCell(cell,event.shiftKey);cell.input.focus()});
    grid.addEventListener('pointermove',event=>{if(!gridSelection.dragging)return;const cell=cellFromTarget(event.target);if(cell)selectGridCell(cell,true)});
    document.addEventListener('pointerup',()=>{gridSelection.dragging=false});
    const pasteGridText=text=>{const matrix=String(text??'').replace(/\\r/g,'').split('\\n');if(matrix.length>1&&matrix[matrix.length-1]==='')matrix.pop();if(!matrix.length||!matrix.some(row=>row.length)){document.getElementById('status').textContent='El portapapeles está vacío';return}if(!gridSelection.anchor){const first=cellFromTarget(document.querySelector('tr[data-row] input[data-field]'));if(!first)return;selectGridCell(first)}const displayed=displayedRows(),origin=displayed.findIndex(row=>Number(row.dataset.row)===gridSelection.anchor.row),visibleFields=names.map((_,index)=>index).filter(index=>visible.has(index)),column=visibleFields.indexOf(gridSelection.anchor.field);let changes=0;matrix.forEach((line,rowOffset)=>line.split('\\t').forEach((value,columnOffset)=>{const targetRow=displayed[origin+rowOffset],fieldIndex=visibleFields[column+columnOffset];if(!targetRow||fieldIndex===undefined)return;const global=Number(targetRow.dataset.row),local=rowNumbers.indexOf(global);if(local<0||!rows[local])return;const values=dirty.get(global)||rows[local].map(entry=>entry.value);values[fieldIndex]=value;dirty.set(global,values);changes++}));if(!changes){document.getElementById('status').textContent='No hay espacio visible para pegar esos datos';return}render();document.getElementById('status').textContent=changes+' celda(s) pegada(s). Cambios pendientes: '+dirty.size};
    const copyGridRange=()=>{const bounds=selectedBounds();if(!bounds)return '';const fieldIndexes=names.map((_,index)=>index).filter(index=>visible.has(index)&&index>=bounds.firstField&&index<=bounds.lastField);return displayedRows().slice(bounds.firstRow,bounds.lastRow+1).map(row=>{const global=Number(row.dataset.row),local=rowNumbers.indexOf(global),values=dirty.get(global)||(rows[local]||[]).map(entry=>entry.value);return fieldIndexes.map(index=>String(values[index]??'')).join('\\t')}).join('\\r\\n')};
    document.addEventListener('copy',event=>{const text=copyGridRange();if(!text)return;event.preventDefault();event.clipboardData?.setData('text/plain',text);vscode.postMessage({command:'writeClipboard',text});document.getElementById('status').textContent='Rango copiado al portapapeles'} ,true);
    const pasteNewRows=(text,startRow=0,startField=0)=>{const matrix=String(text??'').replace(/\\r/g,'').split('\\n');if(matrix.length>1&&matrix[matrix.length-1]==='')matrix.pop();if(!matrix.length||!matrix.some(row=>row.length))return;matrix.forEach((line,rowIndex)=>{const newRowIndex=startRow+rowIndex;while(!newRows[newRowIndex])newRows.push({values:names.map(()=>''),isNew:true});line.split('\\t').forEach((value,fieldIndex)=>{const targetField=startField+fieldIndex;if(targetField<names.length)newRows[newRowIndex].values[targetField]=value})});renderNewRows();document.getElementById('status').textContent=matrix.length+' registro(s) nuevo(s) pegado(s), pendientes de guardar'};
    document.addEventListener('paste',event=>{const text=event.clipboardData?.getData('text');if(text===undefined)return;event.preventDefault();const newInput=event.target&&event.target.closest?event.target.closest('input[data-new-field]'):null;if(newInput){const newRow=newInput.closest('tr[data-new-row]');pasteNewRows(text,Number(newRow?.dataset.newRow)||0,Number(newInput.dataset.newField)||0)}else pasteGridText(text)},true);
    const context=document.createElement('div');let newPasteTarget=null;context.className='grid-context';context.innerHTML='<button type="button" id="gridPaste">Pegar</button>';document.body.appendChild(context);
    const closeContext=()=>context.classList.remove('open');
    grid.addEventListener('contextmenu',event=>{const cell=cellFromTarget(event.target);if(!cell)return;event.preventDefault();newPasteTarget=null;selectGridCell(cell);context.style.left=event.clientX+'px';context.style.top=event.clientY+'px';context.classList.add('open')});
    document.addEventListener('contextmenu',event=>{const input=event.target&&event.target.closest?event.target.closest('input[data-new-field]'):null;if(!input)return;const row=input.closest('tr[data-new-row]');if(!row)return;event.preventDefault();newPasteTarget={row:Number(row.dataset.newRow),field:Number(input.dataset.newField)};context.style.left=event.clientX+'px';context.style.top=event.clientY+'px';context.classList.add('open')});
    context.querySelector('#gridPaste').addEventListener('click',()=>{closeContext();vscode.postMessage({command:'readClipboard'})});
    document.addEventListener('click',event=>{if(!context.contains(event.target))closeContext()});
    window.addEventListener('message',event=>{if(event.data?.command==='clipboardText'){if(newPasteTarget){pasteNewRows(event.data.text,newPasteTarget.row,newPasteTarget.field);newPasteTarget=null}else pasteGridText(event.data.text)}});
    paintGridSelection();
  </script></body>`);
}

function renderStructuredPanelV3(file: string, copybook: string, recordLength: number, initialRows: Array<Array<{ field: string; value: string; usage: string }>>, fields: ReturnType<typeof parseCopybook>, pageSize: number, totalRecords: number, initialStart = 0): string {
  const initial = JSON.stringify(initialRows).replace(/</g, '\\u003c');
  const names = JSON.stringify(initialRows[0]?.map(value => value.field) ?? []);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
   :root{color-scheme:dark}*{box-sizing:border-box}body{height:100vh;min-height:0;display:flex;flex-direction:column;padding:18px 22px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);overflow:hidden}h1{font-size:20px;flex:0 0 auto;margin:0 0 4px}.subtitle{flex:0 0 auto;color:var(--vscode-descriptionForeground);font-size:12px;margin-bottom:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.toolbar{display:flex;align-items:center;gap:7px;flex:0 0 auto;flex-wrap:wrap;padding:10px 12px;background:var(--vscode-sideBar-background);border:1px solid var(--vscode-panel-border);border-radius:6px;margin-bottom:10px}.button,select,input{font:inherit}.button{border:1px solid var(--vscode-button-border,transparent);border-radius:4px;padding:6px 12px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer}.secondary,select,input[type=search],input[type=number]{color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);border-radius:3px;padding:6px 8px}.status{margin-left:auto;color:var(--vscode-descriptionForeground);font-size:12px}.column-picker{position:relative}.column-menu{display:none;position:absolute;top:calc(100% + 5px);right:0;z-index:10;width:260px;max-width:calc(100vw - 32px);max-height:280px;overflow:auto;padding:9px;background:var(--vscode-menu-background);border:1px solid var(--vscode-menu-border);box-shadow:0 5px 14px #0008}.column-menu.open{display:block}.column-menu label{display:block;padding:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.issues{display:none;flex:0 0 auto;margin:0 0 10px;padding:8px 12px;border-left:3px solid var(--vscode-editorWarning-foreground);background:var(--vscode-textBlockQuote-background);max-height:100px;overflow:auto}.issues.visible{display:block}.table-wrap{flex:1 1 auto;min-height:120px;height:auto;overflow:auto;border:1px solid var(--vscode-panel-border);border-radius:6px}table{border-collapse:separate;border-spacing:0;min-width:max-content;width:100%}th{position:sticky;top:0;z-index:2;background:var(--vscode-editorGroupHeader-tabsBackground);font-weight:600;text-align:left;white-space:nowrap;padding:9px 10px;border-bottom:1px solid var(--vscode-panel-border)}td{padding:4px 6px;border-bottom:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background)}tr:hover td{background:var(--vscode-list-hoverBackground)}tr.dirty td{background:color-mix(in srgb,var(--vscode-editorWarning-foreground) 12%,var(--vscode-editor-background))}.row-number{position:sticky;left:0;z-index:1;min-width:45px;text-align:right;background:var(--vscode-editorGroupHeader-tabsBackground)}.pin-2 th:nth-child(2),.pin-2 td:nth-child(2),.pin-3 th:nth-child(2),.pin-3 td:nth-child(2){position:sticky;left:45px;z-index:1;background:var(--vscode-editor-background)}.pin-3 th:nth-child(3),.pin-3 td:nth-child(3){position:sticky;left:190px;z-index:1;background:var(--vscode-editor-background)}td input{min-width:125px;width:100%;padding:6px 8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);border-radius:3px}.pager{display:flex;align-items:center;gap:8px;flex:0 0 auto;flex-wrap:wrap;padding:9px 0 2px;color:var(--vscode-descriptionForeground)}.pager .button{white-space:nowrap}
  </style></head><body><h1>Datos interpretados</h1><div class="subtitle" title="${escapeHtml(file)}">${escapeHtml(file)} · Copybook: ${escapeHtml(copybook)} · Longitud: ${recordLength} · Registros: ${totalRecords}</div><div class="toolbar"><input id="search" type="search" placeholder="Buscar en la página..." style="min-width:220px"><select id="field"><option value="-1">Todos los campos</option></select><label><input id="onlyErrors" type="checkbox"> Solo errores</label><div class="column-picker"><button class="button secondary" id="columnsButton">Columnas ▾</button><div class="column-menu" id="columns"></div></div><button class="button secondary" id="validate">✓ Validar</button><button class="button" id="save">Guardar cambios</button><span class="status" id="status">Sin cambios pendientes</span></div><div class="issues" id="issues"></div><div class="table-wrap"><table id="grid" class="pin-1"><thead id="head"></thead><tbody id="body"></tbody></table></div><div class="pager"><button class="button secondary" id="prev">‹ Anterior</button><span id="pageInfo"></span><button class="button secondary" id="next">Siguiente ›</button><span>Ir a:</span><input id="goto" type="number" min="1" value="1" style="width:76px"><button class="button secondary" id="go">Ir</button><span>Fijar:</span><select id="pin"><option value="1">número</option><option value="2">número + 1ª columna</option><option value="3">número + 2 columnas</option></select></div><script>const vscode=acquireVsCodeApi(),names=${names},total=${totalRecords},size=${pageSize};let rows=${initial},start=0,query='',field=-1,onlyErrors=false,pin=1;const dirty=new Map(),errorRows=new Set(),visible=new Set(names.map((_,i)=>i));const h=v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');const collect=()=>[...dirty].map(([row,values])=>({row,values}));const filtered=()=>rows.map((_,i)=>i).filter(i=>{const global=start+i;if(onlyErrors&&!errorRows.has(global))return false;if(!query)return true;const vals=rows[i].map(v=>String(v.value).toLowerCase());return field<0?vals.some(v=>v.includes(query)):vals[field]?.includes(query)});function render(){const ids=filtered();document.getElementById('head').innerHTML='<tr><th>#</th>'+names.map((n,i)=>visible.has(i)?'<th>'+h(n)+'</th>':'').join('')+'</tr>';document.getElementById('body').innerHTML=ids.map(i=>{const global=start+i,vals=dirty.get(global)||rows[i].map(v=>v.value);return '<tr data-row="'+global+'" class="'+(dirty.has(global)?'dirty':'')+'"><td class="row-number">'+(global+1)+'</td>'+vals.map((v,j)=>visible.has(j)?'<td><input data-field="'+j+'" value="'+h(v)+'" title="'+h(rows[i][j].usage)+'"></td>':'').join('')+'</tr>'}).join('')||'<tr><td>No hay registros para esta página o filtro.</td></tr>';document.querySelectorAll('tr[data-row] input').forEach(input=>input.addEventListener('input',e=>{const global=Number(e.target.closest('tr').dataset.row),local=global-start,vals=dirty.get(global)||rows[local].map(v=>v.value);vals[Number(e.target.dataset.field)]=e.target.value;dirty.set(global,vals);e.target.closest('tr').classList.add('dirty');document.getElementById('status').textContent='Cambios pendientes: '+dirty.size}));document.getElementById('pageInfo').textContent='Registros '+(start+1)+'-'+Math.min(start+rows.length,total)+' de '+total;document.getElementById('prev').disabled=start===0;document.getElementById('next').disabled=start+size>=total}function load(next){start=Math.max(0,Math.min(Math.floor(next/size)*size,total-size));vscode.postMessage({command:'loadPage',start,count:size})}names.forEach((n,i)=>{document.getElementById('field').insertAdjacentHTML('beforeend','<option value="'+i+'">'+h(n)+'</option>');document.getElementById('columns').insertAdjacentHTML('beforeend','<label><input type="checkbox" data-col="'+i+'" checked> '+h(n)+'</label>')});document.getElementById('search').addEventListener('input',e=>{query=e.target.value.toLowerCase();render()});document.getElementById('field').addEventListener('change',e=>{field=Number(e.target.value);render()});document.getElementById('onlyErrors').addEventListener('change',e=>{onlyErrors=e.target.checked;render()});document.getElementById('prev').addEventListener('click',()=>load(start-size));document.getElementById('next').addEventListener('click',()=>load(start+size));document.getElementById('go').addEventListener('click',()=>load((Math.max(1,Number(document.getElementById('goto').value)||1)-1)));document.getElementById('pin').addEventListener('change',e=>{document.getElementById('grid').className='pin-'+e.target.value});document.getElementById('columnsButton').addEventListener('click',()=>document.getElementById('columns').classList.toggle('open'));document.getElementById('columns').addEventListener('change',e=>{if(e.target.dataset.col!==undefined){const i=Number(e.target.dataset.col);e.target.checked?visible.add(i):visible.delete(i);render()}});document.getElementById('validate').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'validateRecords',records})});document.getElementById('save').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'saveRecords',records})});window.addEventListener('message',e=>{if(e.data.command==='pageData'){start=e.data.start;rows=e.data.rows;render()}else{const list=e.data.issues||[];list.forEach(issue=>errorRows.add(issue.row));document.getElementById('issues').innerHTML=list.length?'<strong>Revisa estos campos:</strong><ul>'+list.map(issue=>'<li>Registro '+(issue.row+1)+', '+issue.field+': '+issue.message+'</li>').join('')+'</ul>':'<span>✓ Validación correcta</span>';document.getElementById('issues').classList.add('visible')}});render();</script></body></html>`;
}

function renderStructuredPanel(file: string, copybook: string, recordLength: number, headers: string, decoded: Array<Array<{ field: string; value: string; usage: string }>>): string {
  const rows = decoded.map((row, index) => `<tr data-row="${index}"><td class="row-number">${index + 1}</td>${row.map(value => `<td><input value="${escapeHtml(value.value)}" title="${escapeHtml(value.usage)}"></td>`).join('')}</tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    :root{color-scheme:dark}*{box-sizing:border-box}body{padding:18px 22px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);overflow:hidden}h1{font-size:20px;margin:0 0 4px;font-weight:600}.subtitle{color:var(--vscode-descriptionForeground);font-size:12px;margin-bottom:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.toolbar{display:flex;align-items:center;gap:8px;padding:10px 12px;background:var(--vscode-sideBar-background);border:1px solid var(--vscode-panel-border);border-radius:6px;margin-bottom:12px}.button{border:1px solid var(--vscode-button-border,transparent);border-radius:4px;padding:6px 12px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer}.button:hover{background:var(--vscode-button-hoverBackground)}.button.secondary{color:var(--vscode-foreground);background:var(--vscode-input-background);border-color:var(--vscode-input-border)}.status{margin-left:auto;color:var(--vscode-descriptionForeground);font-size:12px}.issues{display:none;margin:0 0 12px;padding:8px 12px;border-left:3px solid var(--vscode-editorWarning-foreground);background:var(--vscode-textBlockQuote-background);color:var(--vscode-foreground);max-height:110px;overflow:auto}.issues.visible{display:block}.issues ul{margin:0;padding-left:20px}.table-wrap{height:calc(100vh - 175px);overflow:auto;border:1px solid var(--vscode-panel-border);border-radius:6px}table{border-collapse:separate;border-spacing:0;min-width:max-content;width:100%}th{position:sticky;top:0;z-index:2;background:var(--vscode-editorGroupHeader-tabsBackground);color:var(--vscode-foreground);font-weight:600;text-align:left;white-space:nowrap;padding:9px 10px;border-bottom:1px solid var(--vscode-panel-border)}td{padding:4px 6px;border-bottom:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background)}tr:hover td{background:var(--vscode-list-hoverBackground)}tr.dirty td{background:color-mix(in srgb,var(--vscode-editorWarning-foreground) 12%,var(--vscode-editor-background))}.row-number{position:sticky;left:0;z-index:1;color:var(--vscode-descriptionForeground);text-align:right;min-width:42px;background:var(--vscode-editorGroupHeader-tabsBackground)}input{min-width:125px;width:100%;padding:6px 8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);border-radius:3px;outline:none;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size)}input:focus{border-color:var(--vscode-focusBorder);box-shadow:0 0 0 1px var(--vscode-focusBorder)}
  </style></head><body><h1>Datos interpretados</h1><div class="subtitle" title="${escapeHtml(file)}">${escapeHtml(file)} · Copybook: ${escapeHtml(copybook)} · Longitud: ${recordLength}</div><div class="toolbar"><button class="button secondary" id="validate">✓ Validar cambios</button><button class="button" id="save">Guardar cambios</button><span class="status" id="status">Sin cambios pendientes</span></div><div class="issues" id="issues"></div><div class="table-wrap"><table><thead><tr><th>#</th>${headers}</tr></thead><tbody>${rows || '<tr><td>No se encontraron registros.</td></tr>'}</tbody></table></div><script>const vscode=acquireVsCodeApi();const dirty=new Set();const status=document.getElementById('status');const issues=document.getElementById('issues');const collect=()=>[...dirty].map(index=>{const row=document.querySelector('tr[data-row="'+index+'"]');return {row:index,values:[...row.querySelectorAll('input')].map(input=>input.value)};});document.querySelectorAll('tr[data-row]').forEach(row=>row.querySelectorAll('input').forEach(input=>input.addEventListener('input',()=>{const index=Number(row.dataset.row);dirty.add(index);row.classList.add('dirty');status.textContent='Cambios pendientes: '+dirty.size;})));document.getElementById('validate').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'validateRecords',records});});document.getElementById('save').addEventListener('click',()=>{const records=collect();if(records.length)vscode.postMessage({command:'saveRecords',records});});window.addEventListener('message',event=>{const list=event.data.issues||[];issues.innerHTML=list.length?'<strong>Revisa estos campos:</strong><ul>'+list.map(issue=>'<li>Registro '+(issue.row+1)+', '+issue.field+': '+issue.message+'</li>').join('')+'</ul>':'<span>✓ Validación correcta</span>';issues.classList.add('visible');});</script></body></html>`;
}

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
  const copybook = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Seleccionar copybook' });
  if (!copybook?.[0]) return;
  const copybookDocument = await vscode.workspace.openTextDocument(copybook[0]);
  const fields = parseCopybookWithCopies(copybook[0].fsPath, copybookDocument.getText());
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
  publishProblems(dataDocument.uri, copybook[0], fields, records.map((_record, row) => row), issues);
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
    const issues = validateRecordValues(fields, values, encoding);
    issues.forEach(issue => errors.push(`Fila ${rowIndex + 2}, ${issue.field}: ${issue.message}`));
    return Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, values, encoding));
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

function escapeHtml(value: string): string { return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

export function deactivate(): void {}
