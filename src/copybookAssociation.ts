import { basename, dirname, extname, relative, resolve, sep } from 'node:path';

function normalizedPath(value: string): string {
  return value.replace(/\\/g, '/');
}

export function associationKey(dataPath: string, projectRoot?: string): string {
  return normalizedPath(projectRoot ? relative(projectRoot, dataPath) : basename(dataPath));
}

export function storedCopybookPath(copybookPath: string, projectRoot?: string): string {
  return normalizedPath(projectRoot ? relative(projectRoot, copybookPath) : copybookPath);
}

export function resolveStoredCopybookPath(storedPath: string, projectRoot?: string): string {
  return projectRoot ? resolve(projectRoot, storedPath) : storedPath;
}

export function fileStem(filePath: string): string {
  const name = basename(filePath).toLowerCase();
  const extension = extname(name);
  return extension ? name.slice(0, -extension.length) : name;
}

export function isExactCopybookMatch(copybookPath: string, dataPath: string): boolean {
  return fileStem(copybookPath) === fileStem(dataPath);
}

export function copybookMatchScore(copybookPath: string, dataPath: string): number {
  const copybookStem = fileStem(copybookPath);
  const dataStem = fileStem(dataPath);
  let score = 0;
  if (copybookStem === dataStem) score += 100;
  else if (copybookStem.includes(dataStem) || dataStem.includes(copybookStem)) score += 50;
  if (dirname(copybookPath).toLowerCase().split(sep).join('/') === dirname(dataPath).toLowerCase().split(sep).join('/')) score += 20;
  return score;
}
