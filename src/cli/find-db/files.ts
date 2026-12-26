import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** The order in which Next.js looks, so the address the app uses comes first. */
export const FILES = ['.env.development.local', '.env.local', '.env.development', '.env'] as const;
/** Where projects with several apps in one repository keep them. */
const PARENTS = ['apps', 'packages', 'services', ''] as const;
export const PLACES = 'here, in the folders below, and in those below apps, packages and services';
const MOST_FOLDERS = 200;
const LARGEST_FILE = 200_000;
const MOST_IN_ALL = 500_000;

/** `name` is relative to the main folder and written with forward slashes. */
export type FoundFile = { readonly name: string } & ({ readonly folder: string; readonly text: string } | { /** Why it was not read. */ readonly reason: string });
export interface Files { readonly files: readonly FoundFile[]; readonly tooManyFolders: string | undefined }

export function envFiles(main: string): Files {
  const files: FoundFile[] = [];
  const seen = new Set<string>();
  let room = MOST_IN_ALL;
  const { folders, tooMany } = foldersIn(main);
  for (const folder of ['', ...folders]) {
    for (const file of FILES) {
      const name = folder === '' ? file : `${folder}/${file}`;
      const full = path.join(main, name);
      try {
        // A folder that may not be entered is not one of an app.
        try { if (!lstatSync(full, { throwIfNoEntry: false })) continue; } catch { continue; }
        const real = realpathSync(full);
        if (seen.has(real)) continue;
        seen.add(real);
        const info = statSync(real);
        if (isOutside(main, real)) files.push({ name, reason: 'is a link to a place outside this folder, so it was not read' });
        // Opening a pipe would wait for ever.
        else if (!info.isFile() || info.size > Math.min(LARGEST_FILE, room)) files.push({ name, reason: 'was not read, because it is too large or not an ordinary file' });
        else {
          files.push({ name, folder: path.dirname(full), text: readFileSync(real, 'utf8') });
          room -= info.size;
        }
      } catch { files.push({ name, reason: 'could not be read. Check that you may open it' }); }
    }
  }
  return { files, tooManyFolders: tooMany ? `This folder holds many others. Only the first ${MOST_FOLDERS} were searched.` : undefined };
}

function foldersIn(main: string): { folders: string[]; tooMany: boolean } {
  const all = PARENTS.flatMap((parent) => {
    try {
      if (!lstatSync(path.join(main, parent)).isDirectory()) return [];
      // A link is not a directory here, so links are not followed.
      return readdirSync(path.join(main, parent), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')).map((entry) => (parent ? `${parent}/${entry.name}` : entry.name)).sort();
    } catch { return []; }
  });
  return { folders: all.slice(0, MOST_FOLDERS), tooMany: all.length > MOST_FOLDERS };
}

/** The folder of the whole repository, if `main` is a part of it. An app in it may get its address from there. */
export function repositoryAround(main: string): string | undefined {
  for (let at = path.dirname(main); ; at = path.dirname(at)) {
    if (lstatSync(path.join(main, '.git'), { throwIfNoEntry: false })) return undefined;
    if (lstatSync(path.join(at, '.git'), { throwIfNoEntry: false })) return at;
    if (at === path.dirname(at)) return undefined;
  }
}

/** `file` is a real path, with every link already followed. */
export function isOutside(main: string, file: string): boolean {
  const relative = path.relative(realpathSync(main), file);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}
