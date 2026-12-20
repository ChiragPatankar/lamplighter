import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from './agent.ts';
import type { Crew } from './crew.ts';
import { diffAgainstHead } from './git.ts';
import { resolveInside } from './paths.ts';

/** Held files' last attempts are kept here, inside the runs dir. */
export const PATCHES_DIR = 'patches';

/** "source/internal/_curry1.js" keeps its attempt in "source__internal___curry1.js.patch". */
export function patchName(path: string): string {
  return `${path.replaceAll('/', '__')}.patch`;
}

/** The patch file's path, refused when the name would reach outside the patches folder. */
export function patchPath(runsDir: string, name: string): string {
  return resolveInside(join(runsDir, PATCHES_DIR), name, 'patch');
}

/**
 * Saves Tirion's last attempt at a file that is about to be held, before the tree is reset: the working tree
 * against HEAD, new files included. Returns the patch's file name; undefined when there is no runs dir, nothing
 * changed, or the diff could not be taken. Never throws: losing the patch must not cost the record.
 */
export async function saveLastAttempt(crew: Crew, path: string): Promise<string | undefined> {
  const { runsDir, config, log } = crew;
  if (!runsDir) {
    return undefined;
  }
  try {
    const diff = await diffAgainstHead(crew.exec, config.repo, config.include);
    if (diff.trim() === '') {
      return undefined;
    }
    const name = patchName(path);
    const file = patchPath(runsDir, name);
    mkdirSync(join(runsDir, PATCHES_DIR), { recursive: true });
    writeFileSync(file, diff);
    log.line('nightclerk', `kept Tirion's last attempt at ${path} in ${PATCHES_DIR}/${name}`);
    return name;
  } catch (error) {
    log.line('nightclerk', `could not keep Tirion's last attempt at ${path}: ${errorMessage(error)}`);
    return undefined;
  }
}
