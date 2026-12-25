/** Shared by the live page, the save screen and the report, so that they look like one product. */
export const COLOURS = `:root{color-scheme:light dark;--bg:#f3f5f4;--panel:#fff;--ink:#17211d;--dim:#55625c;--line:#d5dcd8;--edge:#7b8a83;--add:#0b6b45;--addbg:#e0f2e8;--del:#a5301f;--delbg:#fae5e1;--mod:#735000;--modbg:#fbefd2;--focus:#1f5fd0;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media(prefers-color-scheme:dark){:root{--bg:#101614;--panel:#18201d;--ink:#e6ece9;--dim:#9aa8a1;--line:#2d3833;--edge:#6f7f78;--add:#74d3a4;--addbg:#143527;--del:#f39a8a;--delbg:#43201a;--mod:#edc266;--modbg:#3a2d10;--focus:#8ab4ff}}`;

export const REPORT_STYLE = `
${COLOURS}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:54rem;margin:auto;padding:2.5rem 1.25rem 4rem}
p,ul,dl,dd,h1,h2,h3{margin:0}ul{padding-left:1.25rem}
h1{font-size:clamp(1.6rem,5vw,2.3rem);line-height:1.15;letter-spacing:-.02em;text-wrap:balance}
h2{margin:2.5rem 0 .6rem;font-size:1.15rem}h3{font-size:1rem}
.lead{margin-top:.75rem;max-width:44rem}.dim{color:var(--dim)}
.name{font-family:var(--mono);font-size:.9em;overflow-wrap:anywhere}
a{color:inherit;text-decoration-color:var(--edge);text-underline-offset:.2em}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px;border-radius:4px}
.box{margin-top:1.25rem;padding:.75rem 1rem;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
.look{background:var(--modbg);border-color:var(--mod)}.look b{color:var(--mod)}
.words{display:grid;grid-template-columns:auto 1fr;gap:.35rem 1rem;margin-top:.5rem}.words dt{white-space:nowrap}
.added{color:var(--add)}.changed{color:var(--mod)}.removed{color:var(--del)}.kind{font-weight:600;white-space:nowrap}
.hidden{padding:.05rem .4rem;border:1px dashed var(--edge);border-radius:4px;color:var(--dim);font-size:.85em;white-space:nowrap}
.table{margin-top:1rem;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
.table>header{display:flex;flex-wrap:wrap;gap:.1rem .9rem;align-items:baseline;padding:.6rem 1rem}
.row{padding:.6rem 1rem .75rem;border-top:1px solid var(--line)}.row>p+*{margin-top:.35rem}
.cells{display:grid;grid-template-columns:repeat(auto-fill,minmax(13rem,1fr));gap:.4rem 1.25rem}.cells div{min-width:0}
.cells dt{font-size:.8rem;color:var(--dim);overflow-wrap:anywhere}.cells dd{font-family:var(--mono);font-size:.9rem;white-space:pre-wrap;overflow-wrap:anywhere}
.cells .wide{grid-column:1/-1}.cells .hidden,.cells i{font-family:system-ui,sans-serif;font-style:normal}
.cells i{color:var(--dim)}
.rest{font-size:.9rem;color:var(--dim)}
summary{cursor:pointer}
.foot{margin-top:3rem;padding-top:1rem;border-top:1px solid var(--line);font-size:.9rem;color:var(--dim)}
@media(max-width:36rem){.words{grid-template-columns:1fr;gap:0}.words dd{margin-bottom:.5rem}.cells{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media print{:root{color-scheme:light;--bg:#fff;--panel:#fff;--ink:#000;--dim:#444;--line:#bbb;--edge:#777;--add:#0b6b45;--del:#a5301f;--mod:#735000;--modbg:#fff}main{padding:0;max-width:none}.box,.row,.table>header{break-inside:avoid}.table>header{break-after:avoid}details::details-content{content-visibility:visible;block-size:auto}}
`;
