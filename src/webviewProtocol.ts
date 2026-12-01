/** Mensajes emitidos por la vista lateral de Record Editor. */
export type SidebarMessage =
  | { command: 'selectData' }
  | { command: 'selectCopybook' }
  | { command: 'openPreview' }
  | { command: 'createFromCopybook' }
  | { command: 'generateOracle' }
  | { command: 'convertCsv' }
  | { command: 'clear' };

const sidebarCommands = new Set<SidebarMessage['command']>([
  'selectData', 'selectCopybook', 'openPreview', 'createFromCopybook',
  'generateOracle', 'convertCsv', 'clear'
]);

/** Los datos de una webview son externos: se validan antes de utilizarlos. */
export function isSidebarMessage(value: unknown): value is SidebarMessage {
  return typeof value === 'object'
    && value !== null
    && 'command' in value
    && typeof (value as { command?: unknown }).command === 'string'
    && sidebarCommands.has((value as { command: SidebarMessage['command'] }).command);
}
