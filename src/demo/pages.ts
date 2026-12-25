import { createHash } from 'node:crypto';
import type { Basket } from './shop.ts';

const euros = (cents: number): string => `€${(cents / 100).toFixed(2)}`;

export function checkoutPage(b: Basket, token: string): string {
  const soldOut = b.inStock === 0;
  return page('Checkout', '', `
<h1>One bell, ready to ring.</h1>
<dl>
  <div><dt>${b.product}</dt><dd>${euros(b.cents)}</dd></div>
  <div><dt>Delivery</dt><dd>Free</dd></div>
  <div class="total"><dt>Total</dt><dd>${euros(b.cents)}</dd></div>
</dl>
<p>For <strong>${b.name}</strong><br>${b.address}<br>${b.email}</p>
<form method="post" action="order">
  <input type="hidden" name="token" value="${token}">
  <button${soldOut ? ' disabled' : ''}>${soldOut ? 'Sold out' : 'Place order'}</button>
</form>
<p class="small">${soldOut ? 'You bought every bell. Start the demo again to restock.' : `${b.inStock} in stock. Nothing is really bought or sent.`}</p>`, `
<p><strong>This is a demo.</strong> RowRipple is watching this shop's database. Place the order, then see what it changed.</p>`);
}

export function thanksPage(b: Basket, order: number, rowripple: string): string {
  return page(`Order ${order}`, 'rung', `
<h1>Thank you, ${b.name.split(' ')[0]}!</h1>
<p>Order ${order} is paid. A confirmation email is on its way to ${b.email}.</p>
<p><a href="./">Place another order</a></p>
<details>
  <summary>What happened here? <span class="small">(gives it away, so look at RowRipple first)</span></summary>
  <p>One click changed five rows in four tables: a new order, its item, one bell less in stock, and <strong>two emails</strong>. They are the same message, so ${b.name.split(' ')[0]} would get it twice.</p>
  <p>The code that saves an order queues the email. The code that takes the payment queues it too. Each looks right by itself, and so does this page. The rows show it.</p>
  <p>We put this mistake here on purpose.</p>
</details>`, `
<p><strong>The shop says all is well.</strong> What did that one click change in its database?</p>
<a class="look" href="${rowripple}" target="_blank" rel="noopener noreferrer">See what changed <span class="small">(new tab)</span></a>`);
}

export const messagePage = (title: string, text: string): string => page(title, '', `<h1>${title}</h1><p>${text}</p>`, '');

const BELL = `<svg viewBox="0 0 320 320" role="img" aria-label="A brass bicycle bell">
<rect class="bar" x="0" y="240" width="250" height="26" rx="13"/><rect class="grip" x="214" y="230" width="106" height="46" rx="16"/><path class="ridge" d="M240 242v22M260 242v22M280 242v22"/>
<rect class="bar" x="136" y="196" width="48" height="62" rx="10"/>
<g class="bell"><path class="lever" d="M226 190q58 0 70-46" /><circle class="tip" cx="297" cy="138" r="15"/>
<path class="dome" d="M44 206a116 116 0 0 1 232 0z"/><path class="shine" d="M76 184a86 86 0 0 1 58-66"/>
<rect class="rim" x="34" y="200" width="252" height="20" rx="10"/><circle class="tip" cx="160" cy="88" r="12"/></g></svg>`;

function page(title: string, mood: string, main: string, guide: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Bell &amp; Spoke</title><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 9 9'%3E%3Ccircle cx='4.5' cy='4.5' r='4.5' fill='%23ffc928'/%3E%3C/svg%3E">
<style>${STYLE}</style></head><body class="${mood}">
${guide === '' ? '' : `<aside aria-label="About this demo">${guide}</aside>`}
<header>Bell &amp; Spoke</header>
<div class="shop"><div class="art">${BELL}</div><main>${main}</main></div>
</body></html>`;
}

const STYLE = `
:root{color-scheme:light dark;--sun:#ffc928;--ink:#16204a;--card:#fff;--go:#2338c9;--on-go:#fff;--line:#d9ddf0;--dome:#fff3c4;--rim:#16204a;--guide:#16204a;--on-guide:#fff}
@media(prefers-color-scheme:dark){:root{--sun:#131a3a;--ink:#eef0ff;--card:#1e2750;--go:#ffc928;--on-go:#16204a;--line:#3a4576;--dome:#ffc928;--rim:#fff3c4;--guide:#05081a}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--sun);color:var(--ink);font:1.0625rem/1.5 ui-rounded,system-ui,sans-serif}
aside{display:flex;flex-wrap:wrap;gap:.75rem 1.5rem;align-items:center;justify-content:center;padding:.9rem 1.25rem;background:var(--guide);color:var(--on-guide)}
aside p{margin:0}
.look{padding:.6rem 1.2rem;border-radius:99px;background:#ffc928;color:#16204a;font-weight:700;text-decoration:none}
header{padding:1.5rem 1.25rem 0;text-align:center;font-size:1.4rem;font-weight:800;letter-spacing:-.01em}
.shop{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:3rem;align-items:center;width:100%;max-width:62rem;margin:0 auto;padding:1.5rem 1.25rem 3rem}
.art svg{display:block;width:100%;max-width:24rem;margin:auto}
.bar,.rim,.tip{fill:var(--rim)}.grip{fill:var(--go)}.ridge{stroke:var(--on-go);stroke-width:6;stroke-linecap:round}.dome{fill:var(--dome);stroke:var(--rim);stroke-width:8}
.lever,.shine{fill:none;stroke:var(--rim);stroke-width:12;stroke-linecap:round}.shine{stroke:#fff;stroke-width:10}
main{padding:2rem;border-radius:1.75rem;background:var(--card)}
h1{margin:0 0 1rem;font-size:clamp(1.75rem,4vw,2.5rem);line-height:1.1;letter-spacing:-.02em;text-wrap:balance}
dl{margin:0 0 1.25rem}dl div{display:flex;justify-content:space-between;padding:.5rem 0;border-bottom:1px solid var(--line)}dd{margin:0}.total{font-weight:800;font-size:1.2rem}
p{overflow-wrap:anywhere}.small{font-size:.9rem;font-weight:400}
button{width:100%;min-height:3.5rem;border:0;border-radius:99px;background:var(--go);color:var(--on-go);font:inherit;font-size:1.2rem;font-weight:800;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
main a{color:inherit}details{margin-top:1.5rem;padding-top:1rem;border-top:1px solid var(--line)}summary{cursor:pointer;font-weight:700}
:focus-visible{outline:4px solid var(--go);outline-offset:3px}aside :focus-visible{outline-color:#fff}
.bell{transform-origin:160px 230px}
@media(prefers-reduced-motion:no-preference){.rung .bell{animation:ring .5s ease-in-out 2}@keyframes ring{25%{transform:rotate(-7deg)}75%{transform:rotate(7deg)}}}
@media(max-width:44rem){.shop{grid-template-columns:1fr;gap:1rem;align-items:start;padding-top:.5rem}.art svg{max-width:9rem}main{padding:1.5rem}}
`;

/** Allows only this style sheet, by its fingerprint, and the small icon above. No script at all. */
export const CONTENT_POLICY = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
