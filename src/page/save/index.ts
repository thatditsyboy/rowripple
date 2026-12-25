import { createHash, randomBytes } from 'node:crypto';
import { REPORT_FILE, REPORT_STYLE, reportHtml } from '../../outputs/html/index.ts';
import type { Preview, SaveDraft } from '../../privacy/index.ts';
import { saveScreen, SAVE_SCRIPT, SAVE_STYLE } from './screen.ts';

/** What the page's server sends back. */
export interface Answer { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string }

export interface SaveScreens {
  /** Shows a new save screen. Everything is hidden at first. */
  open(draft: SaveDraft, remark: string | null): Answer;
  /** The screen again, with a new preview for the ticks in `form`. */
  update(form: URLSearchParams): Answer;
  /** The file itself, but only if the ticks are still those of the preview. */
  file(form: URLSearchParams): Answer;
  /** What the frame on the screen shows: byte for byte the file. */
  preview(id: string): Answer;
}

/** `file` is made once. Both the frame and the download get this very text. */
interface Open { readonly draft: SaveDraft; readonly remark: string | null; readonly previewId: string; readonly ticks: ReadonlySet<number>; readonly preview: Preview; readonly file: string }

/** Somebody may have a few of these screens open. Each holds a whole result in memory. */
const MOST_OPEN = 4;

const print = (code: string): string => `'sha256-${createHash('sha256').update(code).digest('base64')}'`;
const SCREEN = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `default-src 'none'; style-src ${print(SAVE_STYLE)}; script-src ${print(SAVE_SCRIPT)}; connect-src 'self'; frame-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` };
const REPORT_POLICY = `default-src 'none'; style-src ${print(REPORT_STYLE)}; base-uri 'none'; form-action 'none'; sandbox`;
const GONE: Answer = { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'This save screen is closed. Open it again from the live page.\n' };

export function saveScreens(): SaveScreens {
  const screens = new Map<string, Open>();
  const newId = (): string => randomBytes(12).toString('base64url');

  const show = (id: string, { draft, remark }: Pick<Open, 'draft' | 'remark'>, ticks: ReadonlySet<number>, notice: string | null): Answer => {
    const preview = draft.preview(draft.columns.filter((_, i) => ticks.has(i)));
    const previewId = newId();
    screens.set(id, { draft, remark, ticks, preview, previewId, file: reportHtml(preview.report) });
    return { status: 200, headers: SCREEN, body: saveScreen({ id, previewId, columns: draft.columns, ticks, report: preview.report, warning: preview.warning, remark, notice }) };
  };
  const ticksIn = (form: URLSearchParams): Set<number> => new Set(form.getAll('column').map(Number));

  return {
    open(draft, remark) {
      if (screens.size >= MOST_OPEN) screens.delete(screens.keys().next().value!);
      return show(newId(), { draft, remark }, new Set(), null);
    },
    update(form) {
      const id = form.get('screen') ?? '';
      const screen = screens.get(id);
      return screen ? show(id, screen, ticksIn(form), null) : GONE;
    },
    file(form) {
      const id = form.get('screen') ?? '';
      const screen = screens.get(id);
      if (!screen) return GONE;
      const ticks = ticksIn(form);
      if (screen.previewId !== form.get('preview') || ticks.size !== screen.ticks.size || [...ticks].some((i) => !screen.ticks.has(i))) {
        return show(id, screen, ticks, 'Nothing was saved yet, because your choice changed after the preview was made. This is the new preview. Look at it, then save.');
      }
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `${REPORT_POLICY}; frame-ancestors 'none'`, 'content-disposition': `attachment; filename="${REPORT_FILE}"` }, body: screen.file };
    },
    preview(id) {
      const screen = [...screens.values()].find((s) => s.previewId === id);
      return screen ? { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `${REPORT_POLICY}; frame-ancestors 'self'` }, body: screen.file } : GONE;
    },
  };
}
