import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** The first one wins in most tools, so the address the app uses comes first. */
export const FILES = ['.env.local', '.env.development', '.env'] as const;
/** Where projects with several apps in one repository keep them. */
const PARENTS = ['apps', 'packages'] as const;
const MOST_FOLDERS = 200;
const LARGEST_FILE = 1_000_000;
const MOST_IN_ALL = 5_000_000;

export interface Files {
  /** `name` is relative to the main folder and written with forward slashes. */
  readonly files: readonly { readonly name: string; readonly folder: string; readonly text: string }[];
  /** One sentence for each file or folder that was left out. */
  readonly leftOut: readonly { readonly name: string; readonly reason: string }[];
}

export function envFiles(main: string): Files {
  const files: Files['files'][number][] = [];
  const leftOut: Files['leftOut'][number][] = [];
  const seen = new Set<string>();
  let room = MOST_IN_ALL;
  const { folders, tooMany } = foldersIn(main);
  for (const folder of ['', ...folders]) {
    for (const file of FILES) {
      const name = folder === '' ? file : `${folder}/${file}`;
      const full = path.join(main, name);
      try {
        if (!lstatSync(full, { throwIfNoEntry: false })) continue;
        const real = realpathSync(full);
        if (seen.has(real)) continue;
        seen.add(real);
        const info = statSync(real);
        if (isOutside(realpathSync(main), real)) leftOut.push({ name, reason: 'is a link to a place outside this folder, so it was not read' });
        // Opening a pipe would wait for ever.
        else if (!info.isFile() || info.size > Math.min(LARGEST_FILE, room)) leftOut.push({ name, reason: 'was not read, because it is too large or not an ordinary file' });
        else {
          files.push({ name, folder: path.dirname(full), text: readFileSync(real, 'utf8') });
          room -= info.size;
        }
      } catch { leftOut.push({ name, reason: 'could not be read. Check that you may open it' }); }
    }
  }
  if (tooMany) leftOut.push({ name: PARENTS.join(' and '), reason: `hold many folders, and only the first ${MOST_FOLDERS} were searched` });
  return { files, leftOut };
}

function foldersIn(main: string): { folders: string[]; tooMany: boolean } {
  const all = PARENTS.flatMap((parent) => {
    try {
      if (!lstatSync(path.join(main, parent)).isDirectory()) return [];
      // A link is not a directory here, so links are not followed.
      return readdirSync(path.join(main, parent), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules').map((entry) => `${parent}/${entry.name}`).sort();
    } catch { return []; }
  });
  return { folders: all.slice(0, MOST_FOLDERS), tooMany: all.length > MOST_FOLDERS };
}

function isOutside(main: string, file: string): boolean {
  const relative = path.relative(main, file);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}
