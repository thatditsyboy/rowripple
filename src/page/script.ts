/**
 * Runs in the browser. It receives finished HTML for each part of the page and changes only what differs,
 * so that scroll position, focus and opened lists stay as they are. Without it, the page still works by reloading.
 */
export const SCRIPT = `'use strict';
const keyOf = (node) => (node.nodeType === 1 && node.dataset.key) || '';

function sync(old, now) {
  if (old.nodeType !== now.nodeType || old.nodeName !== now.nodeName) { old.replaceWith(now); return; }
  if (old.nodeType !== 1) { if (old.data !== now.data) old.data = now.data; return; }
  for (const { name } of [...old.attributes]) if (name !== 'open' && !now.hasAttribute(name)) old.removeAttribute(name);
  // What is open is up to the reader. The server decides only for new elements.
  for (const { name, value } of now.attributes) if (name !== 'open' && old.getAttribute(name) !== value) old.setAttribute(name, value);
  syncChildren(old, now);
}

/** Never moves an element that stays in order: moving one would take the focus out of it. */
function syncChildren(old, now) {
  const wanted = new Set([...now.children].map(keyOf));
  for (const node of [...old.children]) if (keyOf(node) && !wanted.has(keyOf(node))) node.remove();
  const keyed = new Map([...old.children].filter(keyOf).map((node) => [keyOf(node), node]));
  let at = old.firstChild;
  const drop = () => { const gone = at; at = at.nextSibling; gone.remove(); };
  for (const next of [...now.childNodes]) {
    if (keyOf(next)) while (at && !keyOf(at)) drop();
    const same = keyOf(next) ? keyed.get(keyOf(next)) : at && !keyOf(at) ? at : null;
    if (!same) { old.insertBefore(next, at); continue; }
    if (same === at) at = at.nextSibling; else old.insertBefore(same, at);
    sync(same, next);
  }
  while (at) drop();
}

/** Keeps what the reader looks at in place when something above it grows: the focused element, or the topmost one. */
function inPlace(change) {
  const top = (node) => node.getBoundingClientRect().top;
  const focused = document.activeElement !== document.body && top(document.activeElement) >= 0 && top(document.activeElement) < innerHeight && document.activeElement;
  const seen = focused || (scrollY > 0 && [...document.querySelectorAll('h1, h2, h3, summary')].find((node) => top(node) >= 0 && node.checkVisibility()));
  const before = seen && top(seen);
  change();
  if (seen && seen.isConnected) scrollBy({ top: top(seen) - before, behavior: 'instant' });
}

const events = new EventSource('events');
events.onmessage = ({ data }) => inPlace(() => {
  for (const [id, html] of Object.entries(JSON.parse(data))) {
    const next = document.createElement('template');
    next.innerHTML = html;
    syncChildren(document.getElementById(id), next.content);
  }
  document.title = document.getElementById('said').firstChild.textContent + ' RowRipple';
});
events.onerror = () => {
  const note = document.createElement('p');
  note.className = 'box trouble';
  note.textContent = 'RowRipple has stopped, so this page no longer updates and saves no more reports. Start it again in the terminal.';
  document.getElementById('trouble').replaceChildren(note);
  document.getElementById('activity').textContent = 'Stopped.';
  for (const button of document.querySelectorAll('button')) button.disabled = true;
  for (const link of document.querySelectorAll('a.button')) link.removeAttribute('href');
};

/** Paper can't be opened, so everything is. */
let opened = [];
addEventListener('beforeprint', () => { opened = [...document.querySelectorAll('#action details:not([open])')]; for (const node of opened) node.open = true; });
addEventListener('afterprint', () => { for (const node of opened) node.open = false; });

document.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)), redirect: 'manual' }).catch(() => {});
});
`;
