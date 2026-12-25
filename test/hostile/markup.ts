/**
 * Reads HTML the way a browser splits it into tags and text, without using anything of the product.
 * So a test can say what a page really holds, instead of searching it for strings.
 */
export interface Tag { readonly name: string; readonly closing: boolean; readonly attributes: ReadonlyMap<string, string> }
export interface Markup { readonly tags: readonly Tag[]; /** All text a person can see, in order. */ readonly text: string; readonly scripts: readonly string[]; readonly comments: number }

/** Inside these, "<" starts nothing until the closing tag. */
const RAW = new Set(['script', 'style', 'textarea', 'title']);
const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

export const decoded = (text: string): string => text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));?/gi, (all, hex, decimal, name) =>
  (hex ? String.fromCodePoint(parseInt(hex, 16)) : decimal ? String.fromCodePoint(Number(decimal)) : NAMED[name.toLowerCase()] ?? all));

export function parse(html: string): Markup {
  const tags: Tag[] = [];
  const scripts: string[] = [];
  let text = '';
  let comments = 0;
  let at = 0;
  while (at < html.length) {
    const next = html.indexOf('<', at);
    if (next < 0) { text += decoded(html.slice(at)); break; }
    text += decoded(html.slice(at, next));
    const rest = html.slice(next, next + 4);
    if (rest.startsWith('<!--')) { comments++; const end = html.indexOf('-->', next + 4); at = end < 0 ? html.length : end + 3; continue; }
    if (/^<[!?]/.test(rest)) { const end = html.indexOf('>', next); at = end < 0 ? html.length : end + 1; continue; }
    if (!/^<\/?[a-z]/i.test(rest)) { text += '<'; at = next + 1; continue; }
    const closing = rest[1] === '/';
    const name = /[^\s/>]*/y;
    name.lastIndex = next + (closing ? 2 : 1);
    const tag = name.exec(html)![0].toLowerCase();
    at = name.lastIndex;
    const attributes = new Map<string, string>();
    const attribute = /[\s/]*([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/y;
    for (;;) {
      attribute.lastIndex = at;
      const found = attribute.exec(html);
      if (!found) break;
      if (!attributes.has(found[1]!.toLowerCase())) attributes.set(found[1]!.toLowerCase(), decoded(found[2] ?? found[3] ?? found[4] ?? ''));
      at = attribute.lastIndex;
    }
    const end = html.indexOf('>', at);
    at = end < 0 ? html.length : end + 1;
    tags.push({ name: tag, closing, attributes });
    if (!closing && RAW.has(tag)) {
      const close = new RegExp(`</${tag}[\\s/>]`, 'gi');
      close.lastIndex = at;
      const stop = close.exec(html)?.index ?? html.length;
      const inside = html.slice(at, stop);
      if (tag === 'script') scripts.push(inside);
      else if (tag !== 'style') text += decoded(inside);
      at = stop;
    }
  }
  return { tags, text, scripts, comments };
}
