import { COLOURS } from '../outputs/html/index.ts';

/** Colour never stands alone: each kind of change also has a sign and a word. */
export const STYLE = `
${COLOURS}
:root{overflow-anchor:none;scroll-padding-top:4.5rem}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main,.bar>div{max-width:64rem;margin:auto;padding:0 1.25rem}
main{padding-bottom:4rem}
p,ul,dl,dd,h1,h2,h3{margin:0}ul{padding-left:1.25rem}
[hidden]{display:none!important}
.dim{color:var(--dim)}
.name,.val,.key{font-family:var(--mono);font-size:.9em;overflow-wrap:anywhere}
a{color:inherit;text-decoration-color:var(--edge);text-underline-offset:.2em}a:hover{text-decoration-color:currentColor}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px;border-radius:4px}

.bar{background:var(--bg);border-bottom:1px solid var(--line)}
@media(min-height:36rem){.bar{position:sticky;top:0;z-index:1}}
.bar>div{display:flex;flex-wrap:wrap;gap:.5rem 1rem;align-items:center;min-height:3.75rem;padding-top:.5rem;padding-bottom:.5rem}
.bar b{font-weight:650}#database{font-size:.9rem;overflow-wrap:anywhere}#activity{margin-right:auto;font-size:.9rem;color:var(--dim)}
#buttons{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
button,a.button{font:inherit;font-size:.9rem;min-height:2.5rem;padding:.3rem .8rem;border:1px solid var(--edge);border-radius:6px;background:var(--panel);color:inherit;cursor:pointer}
a.button{display:inline-flex;align-items:center;justify-content:center;text-decoration:none}button:hover,a.button:hover{border-color:currentColor}button.main{background:var(--ink);border-color:var(--ink);color:var(--bg)}button:disabled,a.button:not([href]){opacity:.5;cursor:default}
button.small{min-height:1.75rem;padding:.05rem .6rem;font-size:.85rem;font-family:system-ui,sans-serif;font-weight:400}

h1{margin:2.25rem 0 .5rem;font-size:clamp(1.6rem,5vw,2.4rem);line-height:1.15;letter-spacing:-.02em;text-wrap:balance}
h2{margin:2.5rem 0 .6rem;font-size:1.1rem}
.box{margin-top:1rem;padding:.75rem 1rem;border-radius:8px;background:var(--panel);border:1px solid var(--line)}
.box.look{background:var(--modbg);border-color:var(--mod)}.box.look b{color:var(--mod)}
.box.limits{border-color:var(--mod)}.box ul{margin-top:.25rem}
.box.trouble{background:var(--delbg);border-color:var(--del)}

table{border-collapse:collapse}th,td{text-align:left;vertical-align:top;font-weight:400}
.touched{width:100%;background:var(--panel);border:1px solid var(--line);border-radius:8px;border-spacing:0;border-collapse:separate}
.touched th,.touched td{padding:.4rem 1rem;border-top:1px solid var(--line)}.touched tr:first-child>*{border-top:0}
.touched th{font-weight:600;width:20rem}.touched td:nth-child(2){width:15rem}.touched .apart td{color:var(--dim);font-size:.9rem;background:var(--bg)}
.count{white-space:nowrap;font-size:.9rem;margin-right:.75rem}.added,.count.added{color:var(--add)}.changed,.count.changed{color:var(--mod)}.removed,.count.removed{color:var(--del)}

.table{margin-top:1rem;background:var(--panel);border:1px solid var(--line);border-radius:8px}
.table>header{display:flex;flex-wrap:wrap;gap:.25rem .75rem;align-items:center;padding:.5rem 1rem}
.table h3{font-size:1rem}.table header form{margin-left:auto}li form{display:inline}
.row{border-top:1px solid var(--line);color:var(--ink)}
.row>summary{display:grid;grid-template-columns:6.75rem 9rem 1fr;gap:.25rem 1rem;align-items:baseline;padding:.5rem 1rem;cursor:pointer;list-style:none}
.row>summary::-webkit-details-marker{display:none}.row>summary:hover{background:var(--bg)}
.row .kind{font-size:.9rem;font-weight:600;white-space:nowrap}.row .kind::before{content:"\\25B6";display:inline-block;width:1.6em;font-size:.7em;vertical-align:.1em;color:var(--dim);font-weight:400}.row[open] .kind::before{content:"\\25BC"}
.row.added .kind{color:var(--add)}.row.changed .kind{color:var(--mod)}.row.removed .kind{color:var(--del)}
.cells{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.25rem 1rem}.changed .cells{grid-template-columns:repeat(2,minmax(0,1fr))}
.cell{min-width:0}.cell:only-child{grid-column:1/-1}.col{display:block;font-size:.8rem;color:var(--dim);overflow-wrap:anywhere}
.val{white-space:pre-wrap}.val i,.none{font-family:system-ui,sans-serif;font-style:normal;color:var(--dim)}

.rest{display:block;font:.85rem/1.5 system-ui,sans-serif;color:var(--dim)}.second{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;align-items:center;border-color:var(--focus)}.second p{flex:1 1 24rem}
.badge{display:inline-block;font-family:system-ui,sans-serif;padding:0 .4rem;border:1px solid currentColor;border-radius:4px;font-size:.8rem;color:var(--mod)}
del,ins{text-decoration:none;padding:.05rem .25rem;border-radius:3px}del{color:var(--del);background:var(--delbg)}ins{color:var(--add);background:var(--addbg)}
.all{padding:.5rem 1rem 1rem;border-top:1px dashed var(--line);background:var(--bg)}
.all dl{display:grid;grid-template-columns:minmax(8rem,auto) minmax(0,1fr);gap:.15rem 1.25rem}.all dt,.all th{font-size:.85rem;color:var(--dim);overflow-wrap:anywhere}
.row:last-child>.all{border-radius:0 0 8px 8px}.all p{margin-top:.5rem}.all table{margin-bottom:.75rem}.all td,.all th{padding:.15rem 1.25rem .15rem 0}
summary{cursor:pointer}details.more>summary,details.part>summary{padding:.6rem 1rem}details.more>summary{border-top:1px solid var(--line)}
details.part{margin-top:1rem;border:1px solid var(--line);border-radius:8px}details.part>div{padding:0 1rem 1rem}details.part>summary{font-weight:600}
@media(min-width:46.01rem){.again .col,.again .rest{display:none}}
.cut{padding:.6rem 1rem;border-top:1px solid var(--line)}.foot{margin-top:2.5rem;font-size:.9rem}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}

@media(max-width:46rem){
.row>summary{grid-template-columns:auto 1fr}.row>summary .cells{grid-column:1/-1;grid-template-columns:repeat(2,minmax(0,1fr))}.changed>summary .cells{grid-template-columns:1fr}
.table h3{flex:1}.counts{order:1;flex-basis:100%}
.touched tr{display:block;padding:.5rem 1rem;border-top:1px solid var(--line)}.touched tr:first-child{border-top:0}.touched th,.touched td,.touched td:nth-child(2){display:block;width:auto;padding:0;border:0}.touched .apart{background:var(--bg)}
.all dl{grid-template-columns:1fr}.all dd{margin-bottom:.4rem}
.bar{position:static}.bar>div{gap:.25rem .75rem}#buttons{width:100%}#buttons form{flex:1}#buttons button{width:100%;height:100%}#buttons a.button{flex:1}#buttons a:not(.button){flex-basis:100%;font-size:.9rem}}
@media print{.bar{position:static}#buttons,.table header form{display:none}.box,.table,.row{break-inside:avoid}}
`;
