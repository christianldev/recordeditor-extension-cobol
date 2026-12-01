import { escapeHtml } from './webviewHtml';

export interface SidebarState {
  dataPath?: string;
  copybookPath?: string;
  cspSource: string;
}

/** Renderizador puro de la barra lateral; no conoce VS Code ni acceso a disco. */
export function renderSidebarHtml(state: SidebarState): string {
  const dataName = state.dataPath?.split(/[\\/]/).pop() ?? 'No seleccionado';
  const copybookName = state.copybookPath?.split(/[\\/]/).pop() ?? 'No seleccionado';
  const nonce = `${Date.now()}${Math.random().toString(16).slice(2)}`;
  const card = (title: string, path: string | undefined, name: string, buttonId: string, buttonLabel: string) => `
    <section class="card"><div class="card-head"><strong>${title}</strong><span class="badge ${path ? 'ready' : ''}">${path ? 'Cargado' : 'Pendiente'}</span></div>
    <span class="file ${path ? 'ready' : ''}" title="${escapeHtml(path ?? '')}">${escapeHtml(name)}</span>
    <button class="secondary" id="${buttonId}">${buttonLabel}</button></section>`;
  return `<!doctype html><html lang="es"><head><meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${state.cspSource}; script-src 'nonce-${nonce}';">
    <style>*{box-sizing:border-box}body{margin:0;padding:16px 14px 20px;color:var(--vscode-foreground);background:var(--vscode-sideBar-background);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size)}h2{margin:0;font-size:19px}.intro,.hint{color:var(--vscode-descriptionForeground);line-height:1.45}.intro{margin:8px 0 18px}.card{margin:10px 0;padding:11px;border:1px solid var(--vscode-panel-border);border-radius:7px;background:color-mix(in srgb,var(--vscode-editor-background) 38%,transparent)}.card-head{display:flex;justify-content:space-between;gap:8px}.badge{padding:2px 6px;border-radius:10px;color:var(--vscode-descriptionForeground);background:var(--vscode-badge-background);font-size:10px}.badge.ready{color:var(--vscode-testing-iconPassed)}.file{display:block;margin:9px 0;padding:7px 8px;border-radius:4px;color:var(--vscode-descriptionForeground);background:var(--vscode-input-background);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.file.ready{color:var(--vscode-foreground)}button{width:100%;margin:4px 0 0;padding:8px 10px;border:1px solid var(--vscode-button-border,transparent);border-radius:4px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer;font:inherit}button.secondary{color:var(--vscode-foreground);background:var(--vscode-input-background);border-color:var(--vscode-input-border)}.actions{margin-top:18px;padding-top:14px;border-top:1px solid var(--vscode-panel-border)}.primary{padding:10px;font-weight:600}</style></head><body>
    <h2>Record Editor</h2><p class="intro">Carga los dos archivos para visualizar, validar y editar los campos del registro.</p>
    ${card('Fichero de datos', state.dataPath, dataName, 'data', 'Elegir fichero de datos')}
    ${card('Copybook', state.copybookPath, copybookName, 'copybook', 'Elegir copybook')}
    <div class="actions"><button class="primary" id="open">Abrir vista interpretada</button><button class="secondary" id="create">Crear fichero nuevo desde copybook</button><button class="secondary" id="oracle">Generar fichero desde Oracle</button><button class="secondary" id="csv">Convertir CSV a fichero COBOL</button><button class="secondary" id="clear">Limpiar selección</button><p class="hint">Puedes cambiar cualquiera de los archivos sin cerrar la vista lateral.</p></div>
    <script nonce="${nonce}">const vscode=acquireVsCodeApi();for(const [id,command] of Object.entries({data:'selectData',copybook:'selectCopybook',open:'openPreview',create:'createFromCopybook',oracle:'generateOracle',csv:'convertCsv',clear:'clear'})){document.getElementById(id).addEventListener('click',()=>vscode.postMessage({command}))}</script>
    </body></html>`;
}
