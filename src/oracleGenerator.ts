import * as vscode from 'vscode';
import oracledb, { Connection } from 'oracledb';
import { basename } from 'node:path';
import { parseCopybook } from './copybookParser';
import { encodeRecord, validateRecordValues } from './recordDecoder';
import { DataEncoding, normalizeDataEncoding } from './dataEncoding';
import { writableValueIndexes } from './recordMutation';

interface OracleProfile {
  name: string;
  connectString: string;
  user: string;
}

interface OracleProfilePick extends vscode.QuickPickItem {
  action?: 'new' | 'edit';
  profile?: OracleProfile;
}

const passwordKey = (name: string) => `recordEditor.oracle.password.${encodeURIComponent(name)}`;

export async function generateFromOracle(context: vscode.ExtensionContext): Promise<void> {
  return generateFromOracleAutomatically(context);
  /* Legacy SQL-manual flow retained in history; automatic discovery is used now.
  const profile = await chooseOracleProfile(context);
  if (!profile) return;
  const copybook = await vscode.window.showOpenDialog({
    canSelectMany: false,
    title: 'Selecciona el copybook para generar el fichero Oracle',
    openLabel: 'Usar copybook',
    filters: { 'Copybooks COBOL': ['cpy', 'cbl', 'cob', 'copybook'], 'Todos los archivos': ['*'] }
  });
  if (!copybook?.[0]) return;
  const copybookBytes = await vscode.workspace.fs.readFile(copybook[0]);
  const fields = parseCopybook(Buffer.from(copybookBytes).toString('utf8'));
  if (!fields.length) {
    vscode.window.showWarningMessage('No se encontraron campos elementales en el copybook seleccionado.');
    return;
  }

  const query = await vscode.window.showInputBox({
    title: 'Consulta Oracle para generar datos',
    prompt: 'Solo SELECT o WITH. Los nombres de las columnas se mapean con los campos del copybook.',
    placeHolder: 'SELECT CAMPO_1, CAMPO_2 FROM ESQUEMA.TABLA',
    validateInput: value => isReadOnlyQuery(value) ? undefined : 'Escribe una consulta SELECT o WITH, sin sentencias de modificación.'
  });
  if (!query) return;

  const output = await vscode.window.showSaveDialog({
    title: 'Guardar fichero COBOL generado',
    defaultUri: vscode.Uri.file(`${copybook[0].fsPath}.${profile.name}.dat`),
    saveLabel: 'Generar fichero'
  });
  if (!output) return;

  const password = await getOraclePassword(context, profile);
  if (password === undefined) return;
  const encoding = normalizeDataEncoding(vscode.workspace.getConfiguration('recordEditor').get<string>('dataEncoding', 'windows1252'));
  const recordLength = fields.reduce((length, field) => Math.max(length, field.start + field.length), 0);

  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Record Editor: consultando Oracle', cancellable: true }, async (progress, token) => {
    let connection: Connection | undefined;
    try {
      connection = await oracledb.getConnection({ user: profile.user, password, connectString: profile.connectString });
      const result = await connection.execute(stripTrailingSemicolon(query), [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
      if (token.isCancellationRequested) return;
      const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
      const columnNames = Object.keys(rows[0] ?? {}).map(name => name.toUpperCase());
      const mapped = fields.filter(field => !field.filler && columnNames.includes(normalizeName(field.name)));
      if (!rows.length) {
        vscode.window.showWarningMessage('La consulta no devolvió registros; no se generó ningún fichero.');
        return;
      }
      if (!mapped.length) {
        vscode.window.showWarningMessage(`No hay columnas que coincidan con el copybook. Ejemplo esperado: ${fields.find(field => !field.filler)?.name ?? 'CAMPO'}.`);
        return;
      }

      progress.report({ message: `Convirtiendo ${rows.length.toLocaleString()} registros…` });
      const contents = Buffer.concat(rows.map(row => {
        const source = new Map(Object.entries(row).map(([key, value]) => [normalizeName(key), value]));
        const values = fields.flatMap(field => Array.from({ length: field.occurs }, () => field.filler ? '' : oracleValue(source.get(normalizeName(field.name)), field.name)));
        return Buffer.from(encodeRecord(Buffer.alloc(recordLength, 0), fields, values, encoding));
      }));
      if (token.isCancellationRequested) return;
      await vscode.workspace.fs.writeFile(output, contents);
      vscode.window.showInformationMessage(`Fichero generado: ${basename(output.fsPath)} · ${rows.length.toLocaleString()} registros · ${recordLength} bytes.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(`Oracle: no se pudo generar el fichero. ${message}`);
    } finally {
      await connection?.close().catch(() => undefined);
    }
  });
  */
}

interface OracleTableCandidate { owner: string; table: string; columns: Map<string, string>; confidence: number; }
interface OracleRecipe { name: string; copybook: string; owner: string; table: string; columns: Array<[string, string]>; filters: OracleFilters; limit: string; }

async function generateFromOracleAutomatically(context: vscode.ExtensionContext): Promise<void> {
  const profile = await chooseOracleProfile(context);
  if (!profile) return;
  const copybook = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Selecciona el copybook COBOL', openLabel: 'Usar copybook', filters: { 'Copybooks COBOL': ['cpy', 'cbl', 'cob', 'copybook'], 'Todos los archivos': ['*'] } });
  if (!copybook?.[0]) return;
  const fields = parseCopybook(Buffer.from(await vscode.workspace.fs.readFile(copybook[0])).toString('utf8'));
  const dataFields = fields.filter(field => !field.filler);
  if (!dataFields.length) { vscode.window.showWarningMessage('El copybook no contiene campos utilizables.'); return; }
  const password = await getOraclePassword(context, profile);
  if (!password) return;
  let candidates: OracleTableCandidate[];
  try {
    candidates = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Record Editor: buscando la tabla Oracle compatible' }, async () => discoverTables(profile, password, dataFields.map(field => normalizeName(field.name))));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`No se pudo detectar la tabla Oracle: ${detail}`);
    return;
  }
  if (!candidates.length) { vscode.window.showWarningMessage('No encontré una tabla con columnas compatibles. Comprueba permisos sobre ALL_TAB_COLUMNS o los nombres de la copybook.'); return; }
  const selected = await vscode.window.showQuickPick(candidates.map(candidate => ({ label: `${candidate.owner}.${candidate.table}`, description: `Confianza ${Math.round(candidate.confidence * 100)}% · ${candidate.columns.size}/${dataFields.length} campos coinciden`, detail: [...candidate.columns.entries()].slice(0, 5).map(([field, column]) => `${field} ← ${column}`).join('   '), candidate })), { title: 'Selecciona la tabla detectada', placeHolder: 'La primera opción es la coincidencia recomendada' });
  if (!selected) return;
  const filters = await chooseOracleFilters(selected.candidate);
  if (!filters) return;
  const limitText = await vscode.window.showInputBox({ title: 'Cantidad de registros', prompt: 'Máximo de registros que se generarán', value: '1000', validateInput: value => /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 500000 ? undefined : 'Escribe un número entre 1 y 500000.' });
  if (!limitText) return;
  const saveRecipe = await vscode.window.showInformationMessage('¿Guardar esta configuración como receta reutilizable?', 'Guardar receta', 'Ahora no');
  if (saveRecipe === 'Guardar receta') {
    const recipeName = await vscode.window.showInputBox({ title: 'Guardar receta', prompt: 'Nombre de la receta', value: `${selected.candidate.owner}.${selected.candidate.table}` });
    if (recipeName) {
      const recipes = context.workspaceState.get<OracleRecipe[]>('oracle.recipes', []).filter(recipe => recipe.name !== recipeName);
      recipes.push({ name: recipeName, copybook: copybook[0].fsPath, owner: selected.candidate.owner, table: selected.candidate.table, columns: [...selected.candidate.columns.entries()], filters, limit: limitText });
      await context.workspaceState.update('oracle.recipes', recipes);
      vscode.window.showInformationMessage(`Receta “${recipeName}” guardada.`);
    }
  }
  const output = await vscode.window.showSaveDialog({ title: 'Guardar fichero COBOL generado', defaultUri: vscode.Uri.file(`${copybook[0].fsPath}.${selected.candidate.table}.dat`), saveLabel: 'Generar fichero' });
  if (!output) return;
  const recordLength = fields.reduce((length, field) => Math.max(length, field.start + field.length), 0);
  const encoding = normalizeDataEncoding(vscode.workspace.getConfiguration('recordEditor').get<string>('dataEncoding', 'windows1252'));
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Record Editor: generando fichero Oracle', cancellable: true }, async (progress, token) => {
    let connection: Connection | undefined;
    try {
      connection = await oracledb.getConnection({ user: profile.user, password, connectString: profile.connectString });
      const columnList = [...new Set(selected.candidate.columns.values())];
      const where = filters.clauses.length ? ` WHERE ${filters.clauses.join(' AND ')} AND ROWNUM <= :limit` : ' WHERE ROWNUM <= :limit';
      const sql = `SELECT ${columnList.map(column => `"${column.replace(/"/g, '""')}"`).join(', ')} FROM "${selected.candidate.owner.replace(/"/g, '""')}"."${selected.candidate.table.replace(/"/g, '""')}"${where}`;
      const result = await connection.execute(sql, { ...filters.binds, limit: Number(limitText) }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
      if (!rows.length) { vscode.window.showWarningMessage('La tabla no devolvió registros para generar.'); return; }
      const prepared = rows.map(row => {
        const source = new Map(Object.entries(row).map(([column, value]) => [normalizeName(column), value]));
        const values = fields.flatMap(field => Array.from({ length: field.occurs }, () => field.filler ? '' : oracleValue(source.get(normalizeName(selected.candidate.columns.get(normalizeName(field.name)) ?? '')), field.name)));
        return values;
      });
      const writableRecords: ReadonlySet<number>[] = [];
      const issues = prepared.flatMap((values, row) => {
        try {
          const writable = writableValueIndexes(undefined, fields, values, encoding);
          writableRecords[row] = writable;
          return validateRecordValues(fields, values, encoding, writable).map(issue => `Registro ${row + 1}, ${issue.field}: ${issue.message}`);
        } catch (error) {
          return [`Registro ${row + 1}, REDEFINES: ${error instanceof Error ? error.message : String(error)}`];
        }
      });
      if (issues.length) { vscode.window.showErrorMessage(`Validación bloqueó la generación: ${issues.length} error(es). ${issues[0]}`); return; }
      const preview = await vscode.window.showQuickPick([{ label: '$(check) Generar fichero', description: `${rows.length} registros válidos` }, ...prepared.slice(0, 10).map((values, index) => ({ label: `Registro ${index + 1}`, description: values.slice(0, 4).join(' | '), detail: values.join(' | ') }))], { title: `Vista previa: ${rows.length} registros válidos`, placeHolder: 'Selecciona “Generar fichero” para confirmar' });
      if (!preview || !preview.label.includes('Generar fichero')) return;
      progress.report({ message: `Convirtiendo ${rows.length.toLocaleString()} registros…` });
      const contents = Buffer.concat(prepared.map((values, row) => Buffer.from(encodeRecord(Buffer.alloc(recordLength), fields, values, encoding, writableRecords[row]))));
      if (!token.isCancellationRequested) { await vscode.workspace.fs.writeFile(output, contents); vscode.window.showInformationMessage(`Generado ${basename(output.fsPath)}: ${rows.length.toLocaleString()} registros desde ${selected.candidate.owner}.${selected.candidate.table}.`); }
    } catch (error) { vscode.window.showErrorMessage(`Oracle: ${error instanceof Error ? error.message : String(error)}`); }
    finally { await connection?.close().catch(() => undefined); }
  });
}

interface OracleFilters { clauses: string[]; binds: Record<string, string>; }
async function chooseOracleFilters(candidate: OracleTableCandidate): Promise<OracleFilters | undefined> {
  const result: OracleFilters = { clauses: [], binds: {} };
  const fields = [...candidate.columns.entries()].map(([copybook, column]) => ({ label: column, description: `Copybook: ${copybook}`, column }));
  while (true) {
    const field = await vscode.window.showQuickPick([{ label: 'Continuar', description: 'Generar con las condiciones actuales', column: '' }, ...fields], { title: 'Condiciones de generación', placeHolder: result.clauses.length ? `${result.clauses.length} condición(es) aplicadas` : 'Elige un campo o continúa sin filtros' });
    if (!field) return undefined;
    if (!field.column) return result;
    const op = await vscode.window.showQuickPick([{ label: 'Es igual a', sql: '=' }, { label: 'Contiene', sql: 'LIKE', suffix: '%' }, { label: 'Empieza por', sql: 'LIKE', suffix: 'start' }, { label: 'Mayor que', sql: '>' }, { label: 'Menor que', sql: '<' }, { label: 'Está vacío', sql: 'IS NULL' }], { title: `${field.label}: condición` });
    if (!op) return undefined;
    const column = `"${field.column.replace(/"/g, '""')}"`;
    if (op.sql === 'IS NULL') { result.clauses.push(`${column} IS NULL`); continue; }
    const value = await vscode.window.showInputBox({ title: `${field.label}: ${op.label}`, prompt: 'Valor' });
    if (value === undefined) return undefined;
    const key = `filter${result.clauses.length}`;
    result.binds[key] = op.suffix === '%' ? `%${value}%` : op.suffix === 'start' ? `${value}%` : value;
    result.clauses.push(`${column} ${op.sql} :${key}`);
  }
}

async function discoverTables(profile: OracleProfile, password: string, names: string[]): Promise<OracleTableCandidate[]> {
  let connection: Connection | undefined;
  try {
    connection = await oracledb.getConnection({ user: profile.user, password, connectString: profile.connectString });
    const variants = new Map<string, string>();
    for (const name of names) {
      variants.set(name, name);
      // Los copybooks suelen anteponer identificadores técnicos: W09CODENT
      // debe poder asociarse a columnas como CODENT o COD_ENT en Oracle.
      const withoutPrefix = name.replace(/^[A-Z]+\d+/, '');
      if (withoutPrefix.length >= 3) variants.set(withoutPrefix, name);
    }
    const binds: Record<string, string> = {};
    const placeholders = [...variants.keys()].slice(0, 900).map((name, index) => { const key = `p${index}`; binds[key] = name; return `:${key}`; });
    const result = await connection.execute(`SELECT OWNER, TABLE_NAME, COLUMN_NAME FROM ALL_TAB_COLUMNS WHERE REPLACE(UPPER(COLUMN_NAME),'_','') IN (${placeholders.join(',')})`, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    const groups = new Map<string, OracleTableCandidate>();
    for (const row of (result.rows ?? []) as Array<Record<string, unknown>>) {
      const owner = String(row.OWNER), table = String(row.TABLE_NAME), column = String(row.COLUMN_NAME), key = `${owner}.${table}`;
      const copybookField = variants.get(normalizeName(column));
      if (!copybookField) continue;
      const candidate = groups.get(key) ?? { owner, table, columns: new Map(), confidence: 0 };
      candidate.columns.set(copybookField, column); groups.set(key, candidate);
    }
    return [...groups.values()].map(candidate => ({ ...candidate, confidence: candidate.columns.size / names.length })).filter(candidate => candidate.confidence >= .15).sort((a, b) => b.confidence - a.confidence).slice(0, 20);
  } finally { await connection?.close().catch(() => undefined); }
}

export async function manageOracleProfiles(context: vscode.ExtensionContext): Promise<void> {
  const profiles = getProfiles(context);
  const items: OracleProfilePick[] = [
    { label: '$(add) Nuevo perfil Oracle', action: 'new' },
    ...profiles.map(profile => ({ label: profile.name, description: `${profile.user} @ ${profile.connectString}`, action: 'edit' as const, profile }))
  ];
  const selected = await vscode.window.showQuickPick<OracleProfilePick>(items, { title: 'Perfiles Oracle de Record Editor', placeHolder: 'Crea o edita un perfil; la contraseña se guarda de forma segura.' });
  if (!selected) return;
  await editProfile(context, selected.profile, selected.action === 'new');
}

async function chooseOracleProfile(context: vscode.ExtensionContext): Promise<OracleProfile | undefined> {
  const profiles = getProfiles(context);
  const items: OracleProfilePick[] = [
    ...profiles.map(profile => ({ label: profile.name, description: `${profile.user} @ ${profile.connectString}`, profile })),
    { label: '$(add) Configurar un perfil Oracle…', description: 'La contraseña se guarda en el almacén seguro de VS Code' }
  ];
  const selected = await vscode.window.showQuickPick<OracleProfilePick>(items, { title: 'Oracle: seleccionar conexión' });
  if (!selected) return undefined;
  if (!selected.profile) return editProfile(context, undefined, true);
  return selected.profile;
}

async function editProfile(context: vscode.ExtensionContext, existing?: OracleProfile, isNew = false): Promise<OracleProfile | undefined> {
  return openOracleProfileEditor(context, existing, isNew);
  const name = await vscode.window.showInputBox({ title: 'Perfil Oracle', prompt: 'Nombre local del perfil', value: existing?.name, validateInput: value => value.trim() ? undefined : 'El nombre es obligatorio.' });
  if (!name) return undefined;
  const connectString = await vscode.window.showInputBox({ title: 'Perfil Oracle', prompt: 'Connect string: host:puerto/servicio, alias TNS o descriptor', value: existing?.connectString, validateInput: validateConnectString });
  if (!connectString) return undefined;
  const user = await vscode.window.showInputBox({ title: 'Perfil Oracle', prompt: 'Usuario Oracle', value: existing?.user, validateInput: value => value.trim() ? undefined : 'El usuario es obligatorio.' });
  if (!user) return undefined;
  const password = await vscode.window.showInputBox({ title: 'Perfil Oracle', prompt: 'Contraseña (se guarda en SecretStorage)', password: true, ignoreFocusOut: true });
  if (password === undefined) return undefined;

  const profile = { name: name!.trim(), connectString: connectString!.trim(), user: user!.trim() };
  const profiles = getProfiles(context).filter(item => item.name !== existing?.name && item.name !== profile.name);
  profiles.push(profile);
  const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await vscode.workspace.getConfiguration('recordEditor').update('oracleProfiles', profiles, target);
  if (password) await context.secrets.store(passwordKey(profile.name), password!);
  if (isNew) vscode.window.showInformationMessage(`Perfil Oracle “${profile.name}” guardado.`);
  return profile;
}

interface OracleProfileMessage { command: 'test' | 'save' | 'cancel'; name?: string; host?: string; port?: string; service?: string; user?: string; password?: string; advanced?: string; useAdvanced?: boolean; }

function openOracleProfileEditor(context: vscode.ExtensionContext, existing?: OracleProfile, isNew = false): Promise<OracleProfile | undefined> {
  const panel = vscode.window.createWebviewPanel('recordEditorOracleProfile', existing ? `Oracle: ${existing.name}` : 'Nueva conexión Oracle', vscode.ViewColumn.Active, { enableScripts: true });
  panel.webview.html = renderOracleProfileFormV2(existing, parseEasyConnect(existing?.connectString));
  return new Promise(resolve => {
    let completed = false;
    const close = (profile?: OracleProfile) => { if (!completed) { completed = true; panel.dispose(); resolve(profile); } };
    panel.onDidDispose(() => { if (!completed) { completed = true; resolve(undefined); } });
    panel.webview.onDidReceiveMessage(async (message: OracleProfileMessage) => {
      if (message.command === 'cancel') { close(); return; }
      const profile = profileFromMessage(message);
      if (!profile) { panel.webview.postMessage({ command: 'status', kind: 'error', text: 'Completa nombre, host, puerto, servicio y usuario.' }); return; }
      if (message.command === 'test') {
        const password = message.password || await context.secrets.get(passwordKey(existing?.name ?? profile.name));
        if (!password) { panel.webview.postMessage({ command: 'status', kind: 'error', text: 'Escribe la contraseña para probar la conexión.' }); return; }
        try {
          const connection = await oracledb.getConnection({ user: profile.user, password, connectString: profile.connectString });
          await connection.close();
          panel.webview.postMessage({ command: 'status', kind: 'success', text: 'Conexión correcta. Ya puedes guardar el perfil.' });
        } catch (error) { panel.webview.postMessage({ command: 'status', kind: 'error', text: `No se pudo conectar: ${error instanceof Error ? error.message : String(error)}` }); }
        return;
      }
      try {
  const profiles = getProfiles(context).filter(item => item.name !== existing?.name && item.name !== profile.name);
        profiles.push(profile);
        // Los perfiles son personales: guardarlos globalmente evita fallos en
        // carpetas de solo lectura o proyectos sin archivo de configuración.
        await context.globalState.update('oracle.profiles', profiles);
        if (message.password) await context.secrets.store(passwordKey(profile.name), message.password);
        panel.webview.postMessage({ command: 'status', kind: 'success', text: 'Perfil guardado correctamente.' });
        vscode.window.showInformationMessage(`Perfil Oracle “${profile.name}” guardado.`);
        close(profile);
      } catch (error) {
        panel.webview.postMessage({ command: 'status', kind: 'error', text: `No se pudo guardar: ${error instanceof Error ? error.message : String(error)}` });
      }
    });
  });
}

function profileFromMessage(message: OracleProfileMessage): OracleProfile | undefined {
  const name = message.name?.trim();
  const user = message.user?.trim();
  const connectString = (message.useAdvanced ? message.advanced : `${message.host?.trim()}:${message.port?.trim()}/${message.service?.trim()}`)?.trim();
  if (!name || !user || !connectString || (!message.useAdvanced && (!message.host?.trim() || !message.port?.trim() || !message.service?.trim())) || validateConnectString(connectString)) return undefined;
  return { name, user, connectString };
}

function parseEasyConnect(value?: string): { host: string; port: string; service: string } {
  const match = value?.match(/^([^/:()]+):(\d+)\/([^/?()]+)$/);
  return { host: match?.[1] ?? '', port: match?.[2] ?? '1521', service: match?.[3] ?? '' };
}

function renderOracleProfileForm(existing: OracleProfile | undefined, parsed: { host: string; port: string; service: string }): string {
  const nonce = `${Date.now()}${Math.random().toString(16).slice(2)}`;
  const h = (value: string | undefined) => (value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html><html lang="es"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>*{box-sizing:border-box}body{max-width:760px;margin:0 auto;padding:38px 28px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}.eyebrow{color:var(--vscode-textLink-foreground);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}h1{margin:8px 0;font-size:27px}.intro{margin:0 0 26px;color:var(--vscode-descriptionForeground);line-height:1.5}.card{padding:22px;border:1px solid var(--vscode-panel-border);border-radius:10px;background:var(--vscode-sideBar-background)}.grid{display:grid;grid-template-columns:1fr 1fr;gap:15px}.wide{grid-column:1/-1}label{display:block;color:var(--vscode-descriptionForeground);font-size:12px;font-weight:600}input,textarea{width:100%;margin-top:6px;padding:10px 11px;border:1px solid var(--vscode-input-border);border-radius:5px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);font:inherit}.connection{display:grid;grid-template-columns:100px 1fr;gap:10px}.help{margin:18px 0 0;padding:12px;border-left:3px solid var(--vscode-textLink-foreground);color:var(--vscode-descriptionForeground);background:var(--vscode-textBlockQuote-background);font-size:12px;line-height:1.45}.status{display:none;margin-top:16px;padding:10px 12px;border-radius:5px}.status.show{display:block}.status.success{color:var(--vscode-testing-iconPassed);background:color-mix(in srgb,var(--vscode-testing-iconPassed) 12%,transparent)}.status.error{color:var(--vscode-errorForeground);background:color-mix(in srgb,var(--vscode-errorForeground) 12%,transparent)}details{margin-top:18px}summary{cursor:pointer;color:var(--vscode-textLink-foreground)}.actions{display:flex;justify-content:flex-end;gap:9px;margin-top:24px}button{padding:9px 14px;border:1px solid var(--vscode-button-border,transparent);border-radius:5px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);font:inherit;cursor:pointer}button.secondary{color:var(--vscode-foreground);background:var(--vscode-input-background);border-color:var(--vscode-input-border)}@media(max-width:570px){body{padding:22px 16px}.grid,.connection{grid-template-columns:1fr}}</style></head><body><div class="eyebrow">Record Editor · Oracle</div><h1>${existing ? 'Editar conexión' : 'Conecta Oracle en un minuto'}</h1><p class="intro">Guarda una conexión reutilizable. La contraseña se cifra en VS Code y no queda en el proyecto.</p><main class="card"><div class="grid"><label class="wide">Nombre del perfil<input id="name" value="${h(existing?.name)}" placeholder="Ej.: Desarrollo o Producción"></label><label>Host o IP<input id="host" value="${h(parsed.host)}" placeholder="10.22.98.132"></label><label>Usuario Oracle<input id="user" value="${h(existing?.user)}" placeholder="MI_USUARIO"></label><div class="wide connection"><label>Puerto<input id="port" value="${h(parsed.port)}" inputmode="numeric"></label><label>Servicio<input id="service" value="${h(parsed.service)}" placeholder="MDPPROY"></label></div><label class="wide">Contraseña<input id="password" type="password" placeholder="${existing ? 'Déjala vacía para conservar la actual' : 'Contraseña Oracle'}"></label></div><p class="help"><strong>Formato habitual:</strong> IP o host + puerto + servicio. Ejemplo: <code>10.22.98.132:1521/MDPPROY</code>. El puerto suele ser <strong>1521</strong>.</p><details><summary>Conexión avanzada: alias TNS o descriptor</summary><label>Connect string completo<textarea id="advanced" rows="3">${h(existing?.connectString)}</textarea></label><label><input id="useAdvanced" type="checkbox"> Usar conexión avanzada</label></details><div id="status" class="status"></div><div class="actions"><button id="cancel" class="secondary">Cancelar</button><button id="test" class="secondary">Probar conexión</button><button id="save">Guardar perfil</button></div></main><script nonce="${nonce}">const vscode=acquireVsCodeApi(),get=()=>({name:name.value,host:host.value,port:port.value,service:service.value,user:user.value,password:password.value,advanced:advanced.value,useAdvanced:useAdvanced.checked});test.onclick=()=>vscode.postMessage({command:'test',...get()});save.onclick=()=>vscode.postMessage({command:'save',...get()});cancel.onclick=()=>vscode.postMessage({command:'cancel'});window.addEventListener('message',e=>{const d=e.data;if(d.command==='status'){status.textContent=d.text;status.className='status show '+d.kind}});</script></body></html>`;
}

function renderOracleProfileFormV2(existing: OracleProfile | undefined, parsed: { host: string; port: string; service: string }): string {
  const nonce = `${Date.now()}${Math.random().toString(16).slice(2)}`;
  const h = (value: string | undefined) => (value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html><html lang="es"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>
*{box-sizing:border-box}body{max-width:760px;margin:auto;padding:36px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}.tag{color:var(--vscode-textLink-foreground);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em}h1{margin:8px 0;font-size:28px}.intro{color:var(--vscode-descriptionForeground);line-height:1.5}.card{margin-top:25px;padding:22px;border:1px solid var(--vscode-panel-border);border-radius:10px;background:var(--vscode-sideBar-background)}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.full{grid-column:1/-1}label{font-size:12px;font-weight:600;color:var(--vscode-descriptionForeground)}input,textarea{width:100%;margin-top:6px;padding:10px;border:1px solid var(--vscode-input-border);border-radius:5px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);font:inherit}.help{margin:18px 0 0;padding:11px 13px;border-left:3px solid var(--vscode-textLink-foreground);background:var(--vscode-textBlockQuote-background);color:var(--vscode-descriptionForeground);font-size:12px;line-height:1.5}details{margin-top:18px}summary{cursor:pointer;color:var(--vscode-textLink-foreground)}.status{display:none;margin-top:16px;padding:10px;border-radius:5px}.status.show{display:block}.status.success{color:var(--vscode-testing-iconPassed)}.status.error{color:var(--vscode-errorForeground)}.actions{display:flex;justify-content:flex-end;gap:9px;margin-top:24px}button{padding:9px 14px;border:1px solid var(--vscode-button-border,transparent);border-radius:5px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);font:inherit;cursor:pointer}button.secondary{color:var(--vscode-foreground);background:var(--vscode-input-background);border-color:var(--vscode-input-border)}@media(max-width:550px){body{padding:20px}.grid{grid-template-columns:1fr}}
</style></head><body><div class="tag">Record Editor · Oracle</div><h1>${existing ? 'Editar conexión' : 'Conecta Oracle en un minuto'}</h1><p class="intro">El perfil se reutiliza al generar tus ficheros. La contraseña se guarda cifrada en VS Code, nunca en el proyecto.</p><section class="card"><div class="grid"><label class="full">Nombre del perfil<input id="profileName" value="${h(existing?.name)}" placeholder="Desarrollo o Producción"></label><label>Host o dirección IP<input id="host" value="${h(parsed.host)}" placeholder="10.22.98.132"></label><label>Usuario Oracle<input id="user" value="${h(existing?.user)}" placeholder="MI_USUARIO"></label><label>Puerto<input id="port" value="${h(parsed.port)}" inputmode="numeric"></label><label>Servicio<input id="service" value="${h(parsed.service)}" placeholder="MDPPROY"></label><label class="full">Contraseña<input id="password" type="password" placeholder="${existing ? 'Déjala vacía para conservarla' : 'Contraseña Oracle'}"></label></div><div class="help"><strong>Ejemplo:</strong> <code>10.22.98.132:1521/MDPPROY</code>. El puerto habitual es 1521.</div><details><summary>Usar alias TNS o descriptor avanzado</summary><label>Connect string<textarea id="advanced" rows="3">${h(existing?.connectString)}</textarea></label><label><input id="useAdvanced" type="checkbox"> Usar la conexión avanzada</label></details><div id="status" class="status"></div><div class="actions"><button id="cancel" class="secondary">Cancelar</button><button id="test" class="secondary">Probar conexión</button><button id="save">Guardar perfil</button></div></section><script nonce="${nonce}">const vscode=acquireVsCodeApi();const el=id=>document.getElementById(id);const values=()=>({name:el('profileName').value,host:el('host').value,port:el('port').value,service:el('service').value,user:el('user').value,password:el('password').value,advanced:el('advanced').value,useAdvanced:el('useAdvanced').checked});el('test').onclick=()=>vscode.postMessage({command:'test',...values()});el('save').onclick=()=>vscode.postMessage({command:'save',...values()});el('cancel').onclick=()=>vscode.postMessage({command:'cancel'});window.addEventListener('message',event=>{const data=event.data;if(data.command==='status'){const box=el('status');box.textContent=data.text;box.className='status show '+data.kind}});</script></body></html>`;
}

function getProfiles(context: vscode.ExtensionContext): OracleProfile[] {
  const value = context.globalState.get<unknown>('oracle.profiles', []);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is OracleProfile => !!item && typeof item === 'object' && typeof (item as OracleProfile).name === 'string' && typeof (item as OracleProfile).connectString === 'string' && typeof (item as OracleProfile).user === 'string');
}

async function getOraclePassword(context: vscode.ExtensionContext, profile: OracleProfile): Promise<string | undefined> {
  const saved = await context.secrets.get(passwordKey(profile.name));
  if (saved) return saved;
  const password = await vscode.window.showInputBox({ title: `Oracle: contraseña para ${profile.name}`, password: true, ignoreFocusOut: true, prompt: 'Se guardará cifrada en VS Code SecretStorage.' });
  if (password) await context.secrets.store(passwordKey(profile.name), password);
  return password;
}

function normalizeName(value: string): string { return value.toUpperCase().replace(/[._\-\s]/g, ''); }
function stripTrailingSemicolon(value: string): string { return value.trim().replace(/;\s*$/, ''); }
function isReadOnlyQuery(value: string): boolean {
  const sql = stripTrailingSemicolon(value);
  return !sql.includes(';') && /^(?:\s|\/\*[\s\S]*?\*\/)*(?:SELECT|WITH)\b/i.test(sql);
}

function validateConnectString(value: string): string | undefined {
  const input = value.trim();
  if (!input) return 'El connect string es obligatorio.';
  // Error frecuente: escribir "host:10.22.98.132/servicio" pensando que
  // el segundo valor es el host. Tras ':' Oracle espera un puerto numérico.
  if (/^[^/:]+:\d{1,3}(?:\.\d{1,3}){3}\//.test(input)) return 'Formato incorrecto: usa 10.22.98.132:1521/MDPPROY (IP:puerto/servicio).';
  return undefined;
}

function oracleValue(value: unknown, fieldName: string): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    const year = value.getFullYear().toString().padStart(4, '0');
    const month = (value.getMonth() + 1).toString().padStart(2, '0');
    const day = value.getDate().toString().padStart(2, '0');
    return /(?:FEC|FECHA|DATE)/i.test(fieldName) ? `${year}${month}${day}` : value.toISOString();
  }
  if (Buffer.isBuffer(value)) return value.toString('latin1');
  return String(value);
}
