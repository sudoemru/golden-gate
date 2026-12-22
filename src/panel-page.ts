/**
 * The panel page — a flight-recorder readout station.
 *
 * One self-contained HTML string (zero dependencies: no framework, no CDN, no
 * web font, no build step). Written with String.raw so the page's own regexes
 * keep their backslashes; the embedded script therefore never uses backticks
 * or template interpolation.
 */
export function panelPage(): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Golden Gate — readout</title>
<style>
:root{
  --paper:#edf0ea;--paper-2:#e4e9e2;--paper-3:#dbe1d8;--sheet:#f6f8f4;
  --grid-1:rgba(38,72,56,.055);--grid-2:rgba(38,72,56,.11);
  --ink:#131c17;--ink-2:#46534b;--ink-3:#5c6a61;--rule:#c5cec3;--rule-2:#d6ddd3;
  --signal:#e8490f;--signal-ink:#b23508;--signal-wash:rgba(232,73,15,.10);
  --ok:#1f6b45;--lane:#26332b;--lane-soft:#8c9a90;
  --shadow:0 1px 2px rgba(20,35,27,.08),0 8px 28px -12px rgba(20,35,27,.22);
  --ui:-apple-system,BlinkMacSystemFont,"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;
  --num:ui-monospace,"SF Mono","Cascadia Mono",Menlo,Consolas,monospace;
  color-scheme:light;
}
@media (prefers-color-scheme: dark){:root:not([data-theme=light]){
  --paper:#0e1311;--paper-2:#141b18;--paper-3:#1a231f;--sheet:#111815;
  --grid-1:rgba(150,200,175,.035);--grid-2:rgba(150,200,175,.075);
  --ink:#dde6e0;--ink-2:#a8b5ad;--ink-3:#8b998f;--rule:#27322d;--rule-2:#1f2924;
  --signal:#ff6a2c;--signal-ink:#ff8d5c;--signal-wash:rgba(255,106,44,.12);
  --ok:#5fc08c;--lane:#c9d5cd;--lane-soft:#5d6c63;
  --shadow:0 1px 2px rgba(0,0,0,.4),0 10px 30px -12px rgba(0,0,0,.6);
  color-scheme:dark;
}}
:root[data-theme=dark]{
  --paper:#0e1311;--paper-2:#141b18;--paper-3:#1a231f;--sheet:#111815;
  --grid-1:rgba(150,200,175,.035);--grid-2:rgba(150,200,175,.075);
  --ink:#dde6e0;--ink-2:#a8b5ad;--ink-3:#8b998f;--rule:#27322d;--rule-2:#1f2924;
  --signal:#ff6a2c;--signal-ink:#ff8d5c;--signal-wash:rgba(255,106,44,.12);
  --ok:#5fc08c;--lane:#c9d5cd;--lane-soft:#5d6c63;
  --shadow:0 1px 2px rgba(0,0,0,.4),0 10px 30px -12px rgba(0,0,0,.6);
  color-scheme:dark;
}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{
  background-color:var(--paper);color:var(--ink);font:13.5px/1.5 var(--ui);
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
  background-image:
    linear-gradient(var(--grid-2) 1px,transparent 1px),linear-gradient(90deg,var(--grid-2) 1px,transparent 1px),
    linear-gradient(var(--grid-1) 1px,transparent 1px),linear-gradient(90deg,var(--grid-1) 1px,transparent 1px);
  background-size:40px 40px,40px 40px,8px 8px,8px 8px;background-attachment:fixed;
}
::selection{background:var(--signal);color:#fff}
:focus-visible{outline:2px solid var(--signal);outline-offset:2px;border-radius:3px}
*{scrollbar-width:thin;scrollbar-color:var(--rule) transparent}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--rule);border-radius:10px;border:3px solid var(--paper)}
a{color:inherit;text-underline-offset:3px;text-decoration-color:var(--rule)}
button,input,select,textarea{font:inherit;color:inherit}
.num,.mono{font-family:var(--num);font-variant-numeric:tabular-nums;font-size:12.5px}
.dim{color:var(--ink-2)}.faint{color:var(--ink-3)}
.sig{color:var(--signal-ink)}
.ok{color:var(--ok)}

/* ---------- frame ---------- */
.app{display:grid;grid-template-columns:212px minmax(0,1fr);grid-template-rows:auto 1fr;min-height:100vh}
.hud{grid-column:1/-1;display:flex;align-items:center;gap:18px;padding:0 18px;height:48px;
  background:var(--sheet);border-bottom:1px solid var(--rule);position:sticky;top:0;z-index:20}
.mark{display:flex;align-items:center;gap:10px;font-weight:650;letter-spacing:-.01em;font-size:16px;white-space:nowrap}
.mark small{font-weight:500;color:var(--ink-3);font-size:12.5px;letter-spacing:0}
.box{width:22px;height:16px;display:block}
.lamp{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;color:var(--ink-2);white-space:nowrap}
.lamp i{width:8px;height:8px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ok) 18%,transparent)}
.lamp.bad i{background:var(--signal);box-shadow:0 0 0 3px var(--signal-wash)}
.lamp.bad{color:var(--signal-ink);font-weight:600}
.upd{font-size:12.5px;color:var(--ink-2);white-space:nowrap;border:1px solid var(--line,currentColor);border-radius:999px;padding:2px 10px;text-decoration:none}
.upd[hidden]{display:none}
.tail{flex:1;min-width:0;display:flex;align-items:center;gap:10px;font-size:12.5px;color:var(--ink-2);overflow:hidden}
.tail .pen{width:7px;height:7px;border-radius:50%;background:var(--signal);flex:none;animation:pen 1.6s ease-in-out infinite}
.tail span.t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@keyframes pen{50%{opacity:.25}}
.seg{display:inline-flex;border:1px solid var(--rule);border-radius:7px;overflow:hidden;background:var(--paper-2)}
.seg button{border:0;background:none;padding:5px 11px;font-size:12.5px;cursor:pointer;color:var(--ink-2)}
.seg button+button{border-left:1px solid var(--rule)}
.seg button[aria-pressed=true]{background:var(--ink);color:var(--paper)}
.iconbtn{border:1px solid var(--rule);background:var(--paper-2);border-radius:7px;width:30px;height:28px;display:grid;place-items:center;cursor:pointer;color:var(--ink-2)}
.iconbtn:hover,.seg button:hover{color:var(--ink)}
.iconbtn svg{width:15px;height:15px}

.rail{border-right:1px solid var(--rule);background:color-mix(in srgb,var(--sheet) 70%,transparent);padding:14px 10px;position:sticky;top:48px;height:calc(100vh - 48px);overflow:auto}
.rail button{display:flex;align-items:center;gap:9px;width:100%;border:0;background:none;padding:7px 10px;border-radius:7px;cursor:pointer;text-align:left;color:var(--ink-2);font-size:13.5px}
.rail button:hover{background:var(--paper-2);color:var(--ink)}
.rail button[aria-current=page]{background:var(--paper-3);color:var(--ink);font-weight:600}
.rail button i{width:6px;height:6px;border-radius:50%;background:transparent;flex:none}
.rail button[aria-current=page] i{background:var(--signal)}
.rail button .c{margin-left:auto;font-family:var(--num);font-size:11px;color:var(--ink-3);font-weight:400}
.rail button .c.hot{color:var(--signal-ink);font-weight:600}
.rail .sep{height:1px;background:var(--rule);margin:10px 6px}
.rail .foot{padding:10px;font-size:11px;color:var(--ink-3);line-height:1.45}

main{padding:20px 24px 80px;min-width:0}
.view{max-width:1480px}
h2{font-size:17px;font-weight:650;margin:0;letter-spacing:-.01em}
h3{font-size:12.5px;font-weight:650;margin:0 0 8px;color:var(--ink)}
.bar{display:flex;align-items:baseline;gap:14px;margin:0 0 10px;flex-wrap:wrap}
.bar .sub{color:var(--ink-3);font-size:12.5px}
.bar .grow{flex:1}
section{margin-bottom:22px}
.sheet{background:var(--sheet);border:1px solid var(--rule);border-radius:10px;box-shadow:var(--shadow)}

/* ---------- trace ---------- */
.trace-wrap{position:relative;padding:12px 14px 8px}
#trace{display:block;width:100%;height:auto;overflow:visible}
#trace.draw .plot{animation:draw 1.1s cubic-bezier(.16,1,.3,1) both}
@keyframes draw{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:var(--ink-3);align-items:center}
.legend span{display:inline-flex;align-items:center;gap:5px}
.legend svg{width:12px;height:12px}
.cursor{position:absolute;top:12px;bottom:30px;width:1px;background:var(--ink);opacity:0;pointer-events:none;transition:opacity .12s}
.readout{position:absolute;top:8px;min-width:190px;max-width:300px;background:var(--ink);color:var(--paper);border-radius:8px;padding:9px 11px;font-size:12.5px;pointer-events:none;opacity:0;transform:translateY(4px);transition:opacity .12s,transform .12s;box-shadow:var(--shadow);z-index:5}
.readout.on,.cursor.on{opacity:1;transform:none}
.readout b{font-family:var(--num);font-weight:600;font-size:11px;display:block;margin-bottom:5px;opacity:.8}
.readout div{display:flex;justify-content:space-between;gap:14px}
.readout .m{color:#ffb08c;display:block;margin-top:4px;white-space:normal}

/* ---------- readings ---------- */
.readings{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}
.readings .reading{border-left:0;border-top:1px solid var(--rule-2);margin-top:-1px}
.readings{overflow:hidden}
.reading{box-shadow:-1px 0 0 var(--rule-2)}
.reading{padding:14px 16px 15px}
.reading h3{display:flex;align-items:center;gap:7px}
.reading h3 svg{width:14px;height:14px;color:var(--ink-3)}
.line{display:flex;align-items:baseline;gap:6px;font-size:12.5px;padding:2.5px 0;color:var(--ink-2)}
.line .lead{flex:1;border-bottom:1px dotted var(--rule);transform:translateY(-3px);min-width:12px}
.line b{font-family:var(--num);font-weight:600;color:var(--ink);font-size:12.5px;font-variant-numeric:tabular-nums}
.line b.sig{color:var(--signal-ink)}
.gatebar{display:flex;height:6px;border-radius:3px;overflow:hidden;background:var(--paper-3);margin:8px 0 6px}
.gatebar span{display:block;height:100%}
.note{font-size:11px;color:var(--ink-3);margin-top:6px;line-height:1.45}

/* ---------- split ---------- */
.split{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:18px;align-items:start}
.list{padding:4px 0}
#log{max-height:620px;overflow:auto}
#newfacts{max-height:680px;overflow:auto}
.row{display:grid;grid-template-columns:48px 96px minmax(0,1fr);gap:10px;padding:6px 14px;font-size:12.5px;align-items:baseline;border-top:1px solid var(--rule-2);cursor:default}
.row:first-child{border-top:0}
.row .t{font-family:var(--num);font-size:11px;color:var(--ink-3)}
.row .a{font-family:var(--num);font-size:11px;color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .s{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .s em{font-style:normal;color:var(--ink-3);margin-right:6px}
.row.gate-deny .s em,.row.gate-ask .s em{color:var(--signal-ink);font-weight:600}
.row.flap{perspective:500px}
.row.flap>*{animation:flap .42s cubic-bezier(.16,1,.3,1) both;transform-origin:50% 0;backface-visibility:hidden}
.row.flap>*:nth-child(2){animation-delay:.05s}.row.flap>*:nth-child(3){animation-delay:.1s}
@keyframes flap{from{transform:rotateX(-92deg);opacity:.2}to{transform:none;opacity:1}}
.filterline{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--ink-2);padding:8px 14px;border-bottom:1px solid var(--rule-2);background:var(--signal-wash)}
.chip{border:1px solid var(--rule);background:var(--paper-2);border-radius:999px;padding:1px 9px;font-size:11px;cursor:pointer;color:var(--ink-2)}
.chip:hover{color:var(--ink)}
.chip[aria-pressed=true]{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.fact{padding:9px 14px;border-top:1px solid var(--rule-2);cursor:pointer;transition:background .12s}
.fact:first-child{border-top:0}
.fact:hover{background:var(--paper-2)}
.fact[aria-selected=true]{background:var(--signal-wash)}
.fact p{margin:0 0 3px;font-size:13.5px;line-height:1.45;overflow-wrap:anywhere}
.meta{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--ink-3);align-items:center}
.meta .mono{font-size:11px}
.tag{font-size:11px;font-weight:650;letter-spacing:.02em;padding:0 6px;border-radius:4px;background:var(--paper-3);color:var(--ink-2);line-height:17px}
.tag.gold{background:var(--signal);color:#fff}
.empty{padding:26px 16px;color:var(--ink-3);font-size:12.5px;text-align:center}
.empty code{font-family:var(--num);background:var(--paper-3);padding:1px 6px;border-radius:4px;color:var(--ink-2)}
.more{display:block;margin:6px auto 10px;border:1px solid var(--rule);background:var(--paper-2);border-radius:7px;padding:5px 14px;font-size:12.5px;cursor:pointer;color:var(--ink-2)}

/* ---------- toolbar / forms ---------- */
.toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid var(--rule-2)}
.field{display:flex;align-items:center;gap:7px;border:1px solid var(--rule);border-radius:7px;background:var(--paper);padding:0 9px;height:30px;min-width:260px;flex:1;max-width:460px}
.field svg{width:14px;height:14px;color:var(--ink-3);flex:none}
.field input{border:0;outline:0;background:none;width:100%;font-size:13.5px}
input.plain,textarea,select{border:1px solid var(--rule);border-radius:7px;background:var(--paper);padding:6px 9px;font-size:13.5px;width:100%}
textarea{min-height:64px;resize:vertical;line-height:1.45}
label.lb{display:block;font-size:11px;color:var(--ink-3);margin:8px 0 4px}
.btn{border:1px solid var(--ink);background:var(--ink);color:var(--paper);border-radius:7px;padding:6px 13px;font-size:12.5px;font-weight:600;cursor:pointer}
.btn.ghost{background:none;color:var(--ink);border-color:var(--rule)}
.btn.sigbtn{background:var(--signal);border-color:var(--signal);color:#fff}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn:hover:not(:disabled){filter:brightness(1.08)}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}

/* ---------- tables ---------- */
table{width:100%;border-collapse:collapse;font-size:12.5px}
th{text-align:left;font-weight:600;font-size:11px;color:var(--ink-3);padding:8px 14px;border-bottom:1px solid var(--rule)}
td{padding:7px 14px;border-top:1px solid var(--rule-2);vertical-align:baseline}
tr.click{cursor:pointer}tr.click:hover td{background:var(--paper-2)}
td.n,th.n{text-align:right;font-family:var(--num);font-variant-numeric:tabular-nums}
.cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;align-items:start}
.pad{padding:14px 16px}

/* ---------- drawer ---------- */
.drawer{position:fixed;top:48px;right:0;bottom:0;width:min(440px,100vw);background:var(--sheet);border-left:1px solid var(--rule);box-shadow:-18px 0 40px -24px rgba(0,0,0,.35);z-index:30;
  transform:translateX(100%);transition:transform .32s cubic-bezier(.16,1,.3,1);display:flex;flex-direction:column}
.drawer.open{transform:none}
@media (min-width:821px){body.drawer-open main{padding-right:464px}}
.drawer header{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--rule)}
.drawer header h2{flex:1}
.drawer .body{overflow:auto;padding:14px 16px 30px}
.drawer .claim{font-size:16px;line-height:1.5;margin:4px 0 10px;overflow-wrap:anywhere}
.receipt{position:relative;padding:8px 10px 8px 22px;border-top:1px solid var(--rule-2);font-size:12.5px}
.receipt:before{content:"";position:absolute;left:6px;top:13px;width:8px;height:8px;border-radius:50%;border:2px solid var(--signal);background:var(--sheet)}
.receipt .s{font-family:var(--num);font-size:11px;overflow-wrap:anywhere;color:var(--ink)}
.receipt .meta{margin-top:2px}
.receipt.out:before{border-color:var(--rule)}
.form{border:1px solid var(--rule);border-radius:9px;padding:10px 12px 12px;margin-top:10px;background:var(--paper)}
#wires{position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:25;overflow:visible}
#wires path{fill:none;stroke:var(--signal);stroke-width:1.4;stroke-dasharray:5 4;animation:current 1.1s linear infinite;opacity:.85}
#wires circle{fill:var(--signal)}
@keyframes current{to{stroke-dashoffset:-18}}
.toast{position:fixed;left:50%;bottom:22px;transform:translate(-50%,20px);opacity:0;background:var(--ink);color:var(--paper);padding:9px 15px;border-radius:9px;font-size:12.5px;z-index:40;transition:.25s cubic-bezier(.16,1,.3,1);box-shadow:var(--shadow);max-width:min(560px,92vw)}
.toast.on{opacity:1;transform:translate(-50%,0)}
.toast.bad{background:var(--signal);color:#fff}
.ask{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px 18px;align-items:center;padding:14px 16px;margin-bottom:12px;border-radius:10px;background:var(--sheet);border:1.5px solid var(--signal);box-shadow:0 0 0 4px var(--signal-wash),var(--shadow);animation:askin .35s cubic-bezier(.16,1,.3,1)}
@keyframes askin{from{transform:translateY(-6px);opacity:0}}
.ask h3{margin:0 0 3px;color:var(--signal-ink);font-size:12.5px}
.ask .call{font-family:var(--num);font-size:12.5px;overflow-wrap:anywhere}
.ask .why{font-size:12.5px;color:var(--ink-2);margin-top:3px}
.ask .clock{font-family:var(--num);font-size:12.5px;color:var(--ink-3);text-align:right}
.ask .clock i{display:block;height:3px;border-radius:2px;background:var(--signal);margin-top:6px;transition:width 1s linear}
.ask .btns{display:flex;gap:8px;grid-column:2;justify-content:flex-end}
.waiting{display:none;align-items:center;gap:6px;font-size:12.5px;font-weight:650;color:#fff;background:var(--signal);border-radius:999px;padding:3px 10px;cursor:pointer;border:0}
.waiting.on{display:inline-flex;animation:pen 1.4s ease-in-out infinite}
.sess{padding:12px 16px;border-top:1px solid var(--rule-2)}
.sess:first-child{border-top:0}
.sess .hd{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;font-size:12.5px}
.sess .hd b{font-size:13.5px}
.mins{display:flex;gap:2px;align-items:flex-end;height:22px;margin:8px 0 6px}
.mins span{flex:1;background:var(--lane);border-radius:1px;min-height:1px;opacity:.85}
.mins span.z{background:var(--rule);opacity:.6}
.steps{display:flex;gap:4px;flex-wrap:wrap}
.step{font-size:11px;padding:1px 7px;border-radius:4px;border:1px solid var(--rule);color:var(--ink-2);white-space:nowrap}
.step.done{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.step.denied,.step.stopped,.step.abandoned{background:var(--signal);border-color:var(--signal);color:#fff}
.step.running{border-color:var(--signal);color:var(--signal-ink)}
.alert{display:flex;gap:10px;align-items:center;padding:10px 14px;border-radius:9px;background:var(--signal);color:#fff;font-weight:600;margin-bottom:16px;font-size:13.5px}
pre.diff{font-family:var(--num);font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--paper);border:1px solid var(--rule-2);border-radius:7px;padding:8px 10px;margin:6px 0 0}
.skel{height:10px;border-radius:5px;background:linear-gradient(90deg,var(--paper-3),var(--paper-2),var(--paper-3));background-size:200% 100%;animation:sk 1.2s linear infinite;margin:9px 14px}
@keyframes sk{to{background-position:-200% 0}}

/* ---------- small screens ---------- */
@media (max-width:1100px){.split,.cols{grid-template-columns:1fr}}
.clamp p{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;cursor:pointer}
.clamp.full p{display:block}
@media (max-width:820px){
  .app{grid-template-columns:1fr;grid-template-rows:auto auto 1fr}
  .rail{align-self:start;align-items:center}
  .lamp span{display:none}.seg button{padding:5px 8px}
  .hud{gap:10px;padding:0 12px}.tail{display:none}.mark small{display:none}
  .rail{position:sticky;top:48px;height:auto;display:flex;gap:4px;overflow-x:auto;padding:8px 10px;border-right:0;border-bottom:1px solid var(--rule);z-index:15;background:var(--sheet)}
  .rail button{width:auto;white-space:nowrap;padding:6px 10px}.rail .sep,.rail .foot{display:none}.rail button i{display:none}
  main{padding:14px 12px 70px}
  .drawer{top:auto;height:82vh;width:100vw;border-left:0;border-top:1px solid var(--rule);border-radius:14px 14px 0 0;transform:translateY(100%)}
  .drawer.open{transform:none}
  #wires{display:none}
  .row{grid-template-columns:52px minmax(0,1fr)}.row .a{display:none}
  .field{min-width:0}
}
@media (prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important}}
</style>
</head>
<body>
<!--
THESIS: The record is the truth; a fact is a mark on the trace. Refuses the card-grid dev dashboard.
OWN-WORLD: Flight-recorder readout — oscillograph paper grid, ink traces, one recorder orange for what stopped or what is selected; cockpit-dark at night.
STORY: See what every agent did, what the gate stopped, what the brain learned and handed over, what it cost — then follow any fact to the exact events behind it.
FIRST VIEWPORT: HUD (chain lamp, live pen), the multi-lane trace full width, the ruled readings band, then the live log beside the newest facts.
SIGNATURE: Open a fact and its receipts are wired to their events on the trace; live rows flip in like a departures board.
-->
<div class="app">
  <header class="hud">
    <div class="mark">
      <svg class="box" viewBox="0 0 22 16" aria-hidden="true"><rect x=".5" y=".5" width="21" height="15" rx="2.5" fill="var(--signal)"/><path d="M5 15.5 13 .5M10 15.5 18 .5" stroke="#fff" stroke-opacity=".75" stroke-width="1.6"/></svg>
      Golden Gate <small>readout</small>
    </div>
    <span class="lamp" id="lamp"><i></i><span>reading the chain…</span></span>
    <a class="upd" id="upd" hidden></a>
    <div class="tail" id="tail"><span class="pen"></span><span class="t">waiting for the next event</span></div>
    <button class="waiting" id="waiting" title="The gate is waiting for you"></button>
    <div class="seg" id="range" role="group" aria-label="Time range">
      <button data-r="24h" aria-pressed="true">24 h</button><button data-r="7d" aria-pressed="false">7 d</button><button data-r="30d" aria-pressed="false">30 d</button>
    </div>
    <button class="iconbtn" id="theme" title="Switch paper / night" aria-label="Switch theme">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11a5.5 5.5 0 0 0 0-11z" fill="currentColor"/></svg>
    </button>
  </header>
  <nav class="rail" id="rail" aria-label="Channels"></nav>
  <main><div id="approvals" aria-live="assertive"></div><div class="view" id="view"></div></main>
</div>
<aside class="drawer" id="drawer" aria-label="Fact and its receipts" aria-hidden="true"></aside>
<svg id="wires" aria-hidden="true"></svg>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script>
"use strict";
var T = new URLSearchParams(location.search).get("t") || "";
var $ = function (s, r) { return (r || document).querySelector(s); };
var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
function n(v) { return Number(v || 0).toLocaleString("en-US"); }
function ago(ts) { if (!ts) return "—"; var s = (Date.now() - Date.parse(ts)) / 1000; if (s < 60) return Math.max(1, Math.round(s)) + "s ago"; if (s < 3600) return Math.round(s / 60) + "m ago"; if (s < 172800) return Math.round(s / 3600) + "h ago"; return Math.round(s / 86400) + "d ago"; }
function hm(ts) { var d = new Date(ts); return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2); }
function dayhm(ts) { var d = new Date(ts); return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" }) + " " + hm(ts); }
function tail(p) { p = String(p || ""); var parts = p.split("/").filter(Boolean); return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : p; }
function api(path, q) {
  var u = "/api" + path + "?t=" + encodeURIComponent(T);
  if (q) Object.keys(q).forEach(function (k) { if (q[k] !== undefined && q[k] !== null && q[k] !== "") u += "&" + k + "=" + encodeURIComponent(q[k]); });
  return fetch(u).then(function (r) { return r.json(); });
}
function act(body) {
  return fetch("/api/action", { method: "POST", headers: { "content-type": "application/json", "x-opengate-token": T }, body: JSON.stringify(body) })
    .then(function (r) { return r.json(); });
}
function toast(msg, bad) { var t = $("#toast"); t.textContent = msg; t.className = "toast on" + (bad ? " bad" : ""); clearTimeout(toast.h); toast.h = setTimeout(function () { t.className = "toast" + (bad ? " bad" : ""); }, 3600); }
var ICON = {
  search: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="7" cy="7" r="4.6"/><path d="m10.5 10.5 3.4 3.4"/></svg>',
  close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m4 4 8 8M12 4l-8 8"/></svg>',
  brain: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 8h10M3 4.5h6M3 11.5h8"/><circle cx="12" cy="4.5" r="1.4"/></svg>',
  gate: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 13V6l5-3 5 3v7M6 13V8h4v5"/></svg>',
  spend: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 12.5h11M4 10V7M8 10V4M12 10V8"/></svg>',
  waste: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 5h10M5 5v8h6V5M6.5 3h3"/></svg>'
};
var MARK = {
  deny: function (x, y, s) { s = s || 6; return '<path d="M' + x + ' ' + (y - s) + 'L' + (x + s) + ' ' + (y + s * .8) + 'H' + (x - s) + 'Z" fill="var(--signal)"/>'; },
  ask: function (x, y, s) { s = s || 6; return '<path d="M' + x + ' ' + (y - s) + 'L' + (x + s) + ' ' + (y + s * .8) + 'H' + (x - s) + 'Z" fill="var(--sheet)" stroke="var(--signal)" stroke-width="1.4"/>'; },
  route: function (x, y, s) { s = s || 5; return '<path d="M' + x + ' ' + (y - s) + 'L' + (x + s) + ' ' + y + 'L' + x + ' ' + (y + s) + 'L' + (x - s) + ' ' + y + 'Z" fill="none" stroke="var(--signal)" stroke-width="1.4"/>'; },
  hint: function (x, y) { return '<circle cx="' + x + '" cy="' + y + '" r="3.2" fill="var(--lane)"/>'; },
  recall: function (x, y) { return '<circle cx="' + x + '" cy="' + y + '" r="3.2" fill="var(--sheet)" stroke="var(--lane)" stroke-width="1.4"/>'; },
  distill: function (x, y) { return '<path d="M' + x + ' ' + (y - 9) + 'V' + (y + 9) + '" stroke="var(--lane)" stroke-width="2"/><circle cx="' + x + '" cy="' + (y - 9) + '" r="2.4" fill="var(--lane)"/>'; }
};
function legendIcon(k) { return '<svg viewBox="-7 -7 14 14">' + MARK[k](0, 0, 5) + '</svg>'; }

/* ---------------- state ---------------- */
var S = { view: "readout", range: "24h", trace: null, overview: null, win: null, facts: null, drawerFact: null, receipts: [], logRows: [] };
try { S.range = localStorage.getItem("og.range") || "24h"; var th = localStorage.getItem("og.theme"); if (th) document.documentElement.dataset.theme = th; } catch (e) {}

var CHANNELS = [
  ["readout", "Readout"], ["live", "Live"], ["approvals", "Approvals"], ["brain", "Brain"], ["docs", "Docs"], ["gate", "Gate"], ["sessions", "Sessions"], ["runs", "Runs"], ["work", "Work"], ["forge", "Skill Forge"], ["spend", "Spend & waste"],
  ["sep"], ["connectors", "Connectors"], ["team", "Team"], ["secrets", "Secrets"], ["datasets", "Datasets"],
  ["sep"], ["replay", "Policy replay"], ["history", "History"], ["gatereport", "Gate report"], ["status", "Status"], ["health", "Health"]
];
function renderRail() {
  var o = S.overview;
  var counts = o ? { brain: n(o.facts.total), gate: (o.gate.deny ? { v: o.gate.deny + " deny", hot: true } : n(o.gate.allow + o.gate.ask + o.gate.deny + o.gate.route)), work: o.todos.open ? { v: n(o.todos.open), hot: false } : "", sessions: n(o.sessions.week) } : {};
  $("#rail").innerHTML = CHANNELS.map(function (c) {
    if (c[0] === "sep") return '<div class="sep"></div>';
    var cv = counts[c[0]], v = cv && typeof cv === "object" ? cv.v : cv, hot = cv && typeof cv === "object" && cv.hot;
    return '<button data-v="' + c[0] + '"' + (S.view === c[0] ? ' aria-current="page"' : "") + '><i></i>' + c[1] + (v ? '<span class="c' + (hot ? " hot" : "") + '">' + esc(v) + "</span>" : "") + "</button>";
  }).join("") + '<div class="foot">Local and read from your own ledger. Every string passed redact(). Tamper-evident, not tamper-proof.</div>';
}
$("#rail").addEventListener("click", function (e) { var b = e.target.closest("button[data-v]"); if (b) go(b.dataset.v); });

function go(v) { if (location.hash !== "#/" + v) history.replaceState(null, "", location.pathname + location.search + "#/" + v); S.view = v; renderRail(); render(); }
window.addEventListener("hashchange", function () { var v = location.hash.replace("#/", ""); if (v && v !== S.view) { S.view = v; renderRail(); render(); } });

function setRange(r) {
  S.range = r; try { localStorage.setItem("og.range", r); } catch (e) {}
  $$("#range button").forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.r === r)); });
  S.win = null; if (S.view === "readout") render();
}
$("#range").addEventListener("click", function (e) { var b = e.target.closest("button[data-r]"); if (b) setRange(b.dataset.r); });
$("#theme").addEventListener("click", function () {
  var root = document.documentElement, dark = getComputedStyle(root).colorScheme === "dark";
  root.dataset.theme = dark ? "light" : "dark"; try { localStorage.setItem("og.theme", root.dataset.theme); } catch (e) {}
  if (S.trace && S.view === "readout") drawTrace(S.trace, false);
});

/* ---------------- HUD ---------------- */
function hud(o) {
  var l = $("#lamp");
  l.className = "lamp" + (o.chain.ok ? "" : " bad");
  l.innerHTML = "<i></i><span>" + (o.chain.ok ? "chain intact · " + n(o.chain.count) + " events" : "CHAIN BROKEN at #" + o.chain.brokenAtId) + "</span>";
  if (o.halt) { l.className = "lamp bad"; l.innerHTML = "<i></i><span>" + esc(o.halt) + "</span>"; }
  var u = $("#upd");
  if (u) { if (o.update) { u.hidden = false; u.textContent = "Golden Gate " + o.update.latest + " is available (you have " + o.update.current + ") — run: opengate update"; } else u.hidden = true; }
  if (o.lastEvent) setTail(o.lastEvent.ts, o.lastEvent.agent, o.lastEvent.summary);
}
function setTail(ts, agent, summary) {
  $("#tail").innerHTML = '<span class="pen"></span><span class="t"><span class="mono">' + hm(ts) + "</span> · " + esc(agent) + " · " + esc(summary || "") + "</span>";
}

/* ---------------- trace ---------------- */
var GUT = 132, LANE = 34, GATE_H = 26, BRAIN_H = 34, AXIS = 22;
function xOf(ts, tr, w) { var f = Date.parse(tr.from), t = Date.parse(tr.to); return GUT + (Date.parse(ts) - f) / (t - f) * (w - GUT - 10); }
function drawTrace(tr, animate) {
  var host = $("#tracewrap"); if (!host) return;
  var svg = $("#trace"), w = Math.max(300, host.clientWidth);
  GUT = w < 600 ? 88 : 132;
  var lanes = tr.lanes.length ? tr.lanes : [{ agent: "no agents", counts: new Array(tr.buckets).fill(0), total: 0 }];
  var h = lanes.length * LANE + GATE_H + BRAIN_H + AXIS + 6, pw = w - GUT - 10, bw = pw / tr.buckets;
  var max = 1; lanes.forEach(function (l) { l.counts.forEach(function (c) { if (c > max) max = c; }); });
  var lmax = 1; tr.learned.forEach(function (c) { if (c > lmax) lmax = c; });
  var out = [], y = 0;
  // time grid
  var from = Date.parse(tr.from), to = Date.parse(tr.to), step = tr.range === "24h" ? 3 * 36e5 : tr.range === "7d" ? 864e5 : 5 * 864e5;
  var first = Math.ceil(from / step) * step; if (tr.range !== "24h") { var d0 = new Date(from); d0.setHours(24, 0, 0, 0); first = d0.getTime(); }
  var grid = [], labels = [], lastLabel = -1e9;
  for (var t = first; t <= to; t += step) {
    var gx = GUT + (t - from) / (to - from) * pw;
    var skip = gx - lastLabel < 46; if (!skip) lastLabel = gx;
    grid.push('<path d="M' + gx.toFixed(1) + " 0V" + (h - AXIS) + '" stroke="var(--rule)" stroke-width="1"/>');
    var d = new Date(t);
    if (!skip) labels.push('<text x="' + gx.toFixed(1) + '" y="' + (h - 7) + '" text-anchor="middle" font-size="11" fill="var(--ink-3)" font-family="var(--num)">' + (tr.range === "24h" ? hm(t) : d.toLocaleDateString("en-GB", { weekday: "short", day: "2-digit" })) + "</text>");
  }
  out.push('<g class="grid">' + grid.join("") + "</g>");
  var plot = [];
  lanes.forEach(function (l) {
    out.push('<text x="0" y="' + (y + LANE / 2 + 4) + '" font-size="11" fill="var(--ink-2)" font-weight="600">' + esc(w < 600 && l.agent.length > 11 ? l.agent.slice(0, 10) + "…" : l.agent) + "</text>" + (w < 600 ? "" : '<text x="' + (GUT - 10) + '" y="' + (y + LANE / 2 + 4) + '" text-anchor="end" font-size="11" fill="var(--ink-3)" font-family="var(--num)">' + n(l.total) + "</text>"));
    plot.push('<path d="M' + GUT + " " + (y + LANE - 3) + "H" + (w - 10) + '" stroke="var(--rule)" stroke-width="1"/>');
    l.counts.forEach(function (c, i) {
      if (!c) return;
      var bh = Math.max(2, Math.sqrt(c / max) * (LANE - 8));
      plot.push('<rect x="' + (GUT + i * bw + .5).toFixed(1) + '" y="' + (y + LANE - 3 - bh).toFixed(1) + '" width="' + Math.max(1, bw - 1).toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="var(--lane)" rx="' + Math.min(1.5, bw / 3) + '"/>');
    });
    y += LANE;
  });
  // gate lane
  out.push('<text x="0" y="' + (y + GATE_H / 2 + 4) + '" font-size="11" fill="var(--signal-ink)" font-weight="600">gate</text>');
  plot.push('<path d="M' + GUT + " " + (y + GATE_H / 2) + "H" + (w - 10) + '" stroke="var(--rule)" stroke-dasharray="2 3"/>');
  tr.marks.forEach(function (m) { if (m.kind === "deny" || m.kind === "ask" || m.kind === "route") plot.push(MARK[m.kind](xOf(m.ts, tr, w).toFixed(1), y + GATE_H / 2 + 1)); });
  y += GATE_H;
  // brain lane
  out.push('<text x="0" y="' + (y + BRAIN_H / 2 + 4) + '" font-size="11" fill="var(--ink-2)" font-weight="600">brain</text>');
  plot.push('<path d="M' + GUT + " " + (y + BRAIN_H - 3) + "H" + (w - 10) + '" stroke="var(--rule)"/>');
  tr.learned.forEach(function (c, i) {
    if (!c) return; var bh = Math.max(2, Math.sqrt(c / lmax) * (BRAIN_H - 12));
    plot.push('<rect x="' + (GUT + i * bw + .5).toFixed(1) + '" y="' + (y + BRAIN_H - 3 - bh).toFixed(1) + '" width="' + Math.max(1, bw - 1).toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="var(--lane-soft)"/>');
  });
  tr.marks.forEach(function (m) { if (m.kind === "hint" || m.kind === "recall" || m.kind === "distill") plot.push(MARK[m.kind](xOf(m.ts, tr, w).toFixed(1), y + 10)); });
  y += BRAIN_H;
  // now
  plot.push('<path d="M' + (w - 10) + " 0V" + y + '" stroke="var(--signal)" stroke-width="1.5"/><circle cx="' + (w - 10) + '" cy="3" r="3" fill="var(--signal)"/>');
  out.push('<g class="plot">' + plot.join("") + '</g><g id="rmarks"></g>' + labels.join(""));
  svg.setAttribute("viewBox", "0 0 " + w + " " + h); svg.setAttribute("width", w); svg.setAttribute("height", h);
  svg.innerHTML = out.join("");
  svg.classList.remove("draw"); if (animate) { void svg.getBoundingClientRect(); svg.classList.add("draw"); }
  S.traceGeom = { w: w, h: h, pw: pw, bw: bw, lanes: lanes.map(function (l) { return l.agent; }), gateY: lanes.length * LANE, brainY: lanes.length * LANE + GATE_H };
  receiptMarks();
}
function laneY(agent) {
  var g = S.traceGeom; if (!g) return null; var i = g.lanes.indexOf(agent);
  if (i < 0) i = g.lanes.indexOf("other");
  return i < 0 ? g.brainY + BRAIN_H / 2 : i * LANE + LANE / 2;
}
function bindTraceHover() {
  var host = $("#tracewrap"), svg = $("#trace"), cur = $("#cursor"), ro = $("#readoutbox");
  function at(e) {
    var g = S.traceGeom, tr = S.trace; if (!g || !tr) return null;
    var r = svg.getBoundingClientRect(), x = (e.clientX - r.left) * (g.w / r.width);
    if (x < GUT || x > g.w - 10) return null;
    var i = Math.min(tr.buckets - 1, Math.max(0, Math.floor((x - GUT) / g.bw)));
    return { i: i, x: GUT + (i + .5) * g.bw, px: e.clientX - host.getBoundingClientRect().left };
  }
  host.addEventListener("mousemove", function (e) {
    var p = at(e); if (!p) { cur.classList.remove("on"); ro.classList.remove("on"); return; }
    var tr = S.trace, t0 = Date.parse(tr.from) + p.i * tr.bucketMs, t1 = t0 + tr.bucketMs;
    var rows = tr.lanes.map(function (l) { return "<div><span>" + esc(l.agent) + '</span><span class="num">' + n(l.counts[p.i]) + "</span></div>"; }).join("");
    var ms = tr.marks.filter(function (m) { var t = Date.parse(m.ts); return t >= t0 && t < t1; }).slice(0, 3)
      .map(function (m) { return '<span class="m">' + esc(m.kind) + " · " + esc(m.label) + "</span>"; }).join("");
    var learned = tr.learned[p.i] ? '<div><span>facts learned</span><span class="num">' + tr.learned[p.i] + "</span></div>" : "";
    ro.innerHTML = "<b>" + esc(tr.range === "24h" ? hm(t0) + "–" + hm(t1) : dayhm(t0) + " – " + hm(t1)) + "</b>" + rows + learned + ms;
    cur.style.left = (p.px) + "px"; cur.classList.add("on");
    var hw = host.clientWidth, left = p.px + 14; if (left + 240 > hw) left = p.px - 250; ro.style.left = Math.max(6, left) + "px"; ro.classList.add("on");
  });
  host.addEventListener("mouseleave", function () { cur.classList.remove("on"); ro.classList.remove("on"); });
  host.addEventListener("click", function (e) {
    var p = at(e); if (!p) return; var tr = S.trace, t0 = Date.parse(tr.from) + p.i * tr.bucketMs;
    S.win = { from: new Date(t0).toISOString(), to: new Date(t0 + tr.bucketMs).toISOString() };
    loadLog(); var log = $("#logsheet"); if (log) log.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
}

/* ---------------- readout ---------------- */
function line(label, value, cls) { return '<div class="line"><span>' + label + '</span><span class="lead"></span><b class="' + (cls || "") + '">' + value + "</b></div>"; }
function readings(o) {
  var g = o.gate, gt = g.allow + g.ask + g.deny + g.route || 1;
  var brain = '<div class="reading"><h3>' + ICON.brain + "Brain</h3>"
    + line("facts standing", n(o.facts.total)) + line("learned this week", "+" + n(o.facts.week)) + line("golden rules", n(o.facts.golden))
    + line("handed to agents", n(o.brain.handed) + ' <span class="faint">in ' + n(o.brain.hints) + " prompts</span>")
    + line("asked by agents", n(o.brain.recallMcp + o.brain.recallTool) + ' <span class="faint">mcp</span> · ' + n(o.brain.recallCli) + ' <span class="faint">cli</span>')
    + (o.distill ? '<div class="note">Last distill ' + ago(o.distill.ts) + " · learned " + n(o.distill.accepted) + (o.distill.failed ? ' · <span class="sig">' + o.distill.failed + " batch(es) failed</span>" : "") + (o.distill.costUsd != null ? " · $" + o.distill.costUsd.toFixed(2) : "") + "</div>" : '<div class="note">No distill this week — <code>opengate distill</code></div>') + "</div>";
  var gate = '<div class="reading"><h3>' + ICON.gate + "Gate · 7 days</h3>"
    + '<div class="gatebar"><span style="width:' + (g.deny / gt * 100) + '%;background:var(--signal)"></span><span style="width:' + ((g.ask + g.route) / gt * 100) + '%;background:color-mix(in srgb,var(--signal) 45%,transparent)"></span><span style="width:' + (g.allow / gt * 100) + '%;background:var(--lane-soft)"></span></div>'
    + line("denied", n(g.deny), g.deny ? "sig" : "") + line("asked", n(g.ask)) + line("routed", n(g.route)) + line("allowed", n(g.allow))
    + (g.topRules.length ? '<div class="note">Most often: ' + esc(g.topRules[0].rule) + " × " + g.topRules[0].n + "</div>" : "") + "</div>";
  var lanes = o.lanes.length ? o.lanes.slice(0, 4).map(function (l) {
    return line(esc(l.lane) + ' <span class="faint">' + l.runs + " run" + (l.runs === 1 ? "" : "s") + "</span>", (l.costUsd != null ? "$" + l.costUsd.toFixed(2) : l.tokens != null ? n(l.tokens) + " tok" : "—"), l.failed ? "sig" : "");
  }).join("") : '<div class="note">No lane has reported spend this week.</div>';
  var spend = '<div class="reading"><h3>' + ICON.spend + "Spend · from receipts</h3>" + lanes + '<div class="note">A figure no receipt carried shows as —, never as zero.</div></div>';
  var w = o.waste;
  var waste = '<div class="reading"><h3>' + ICON.waste + "Repeated work · 7 days</h3>"
    + line("redundant calls", n(w.redundantCalls) + ' <span class="faint">of ' + n(w.analysable) + "</span>") + line("redundancy", (w.rate * 100).toFixed(1) + "%")
    + line("est. tokens re-read", n(w.estTokens))
    + (w.top[0] ? '<div class="note">Most repeated: <span class="mono">' + esc(tail(w.top[0].target)) + "</span> × " + w.top[0].total + "</div>" : "") + "</div>";
  return '<div class="sheet readings">' + brain + gate + spend + waste + "</div>";
}
function logRow(e, flap) {
  var em = e.type === "GateDecision" ? "gate " + (e.decision || "") : e.type === "PostToolUse" ? (e.tool || "tool") : e.type === "UserPromptSubmit" ? "prompt" : e.type;
  var cls = "row" + (flap ? " flap" : "") + (e.type === "GateDecision" && e.decision && e.decision !== "allow" ? " gate-deny" : "");
  return '<div class="' + cls + '" title="#' + e.id + " · " + esc(e.cwd || "") + '"><span class="t">' + hm(e.ts) + '</span><span class="a">' + esc(e.agent) + '</span><span class="s"><em>' + esc(em) + "</em>" + (e.summary === em || e.summary === e.type ? "" : esc(e.summary)) + "</span></div>";
}
function loadLog() {
  var box = $("#log"); if (!box) return;
  var fl = $("#logfilter");
  fl.innerHTML = S.win ? '<div class="filterline">Showing ' + esc(dayhm(S.win.from)) + " – " + esc(hm(S.win.to)) + ' <button class="chip" id="clearwin">show live</button></div>' : "";
  var q = S.win ? { from: S.win.from, to: S.win.to, limit: 120, quiet: 1 } : { limit: 60, quiet: 1 };
  if (S.logAgent) q.agent = S.logAgent;
  api("/events", q).then(function (d) {
    S.logRows = d.events;
    box.innerHTML = d.events.length ? d.events.map(function (e) { return logRow(e, false); }).join("") : '<div class="empty">Nothing recorded in this window.</div>';
  });
}
function factRow(f) {
  return '<div class="fact" data-fact="' + f.id + '"' + (S.drawerFact && S.drawerFact.id === f.id ? ' aria-selected="true"' : "") + "><p>" + (f.golden ? '<span class="tag gold">golden</span> ' : "") + esc(f.content) + '</p><div class="meta"><span class="num">#' + f.id + "</span><span>" + esc(f.kind) + "</span><span>" + f.sources + " receipt" + (f.sources === 1 ? "" : "s") + "</span><span>" + ago(f.createdAt) + '</span><span class="mono">' + esc(tail(f.scope)) + "</span></div></div>";
}
function viewReadout() {
  var v = $("#view");
  v.innerHTML = '<section class="sheet" id="tracesheet"><div class="trace-wrap"><div class="bar"><h2>Trace</h2><span class="sub" id="tracesub"></span><span class="grow"></span><div class="legend">'
    + "<span>" + legendIcon("deny") + "denied</span><span>" + legendIcon("ask") + "asked</span><span>" + legendIcon("route") + "routed</span><span>" + legendIcon("hint") + "facts handed</span><span>" + legendIcon("recall") + "recall</span><span>" + legendIcon("distill") + "distill</span>"
    + '</div></div><div id="tracewrap" style="position:relative"><svg id="trace" role="img" aria-label="Activity per agent over time, with gate and brain events"></svg><div class="cursor" id="cursor"></div><div class="readout" id="readoutbox"></div></div></div></section>'
    + '<section id="readings"><div class="skel" style="height:120px"></div></section>'
    + '<section class="split"><div class="sheet" id="logsheet"><div class="bar pad" style="margin:0;padding-bottom:6px"><h2>Event log</h2><span class="sub" id="logsub">live</span><span class="grow"></span><span id="agentchips"></span></div><div id="logfilter"></div><div class="list" id="log"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div></div>'
    + '<div class="sheet"><div class="bar pad" style="margin:0;padding-bottom:6px"><h2>Newest facts</h2><span class="grow"></span><a href="#/brain" class="sub">all ' + (S.overview ? n(S.overview.facts.total) : "") + "</a></div><div id=\"newfacts\"><div class=\"skel\"></div><div class=\"skel\"></div></div></div></section>";
  $("#tracesub").textContent = S.range === "24h" ? "last 24 hours · 15-minute grain" : S.range === "7d" ? "last 7 days · hourly" : "last 30 days · 6-hour grain";
  bindTraceHover();
  api("/trace", { range: S.range }).then(function (tr) { S.trace = tr; drawTrace(tr, true); chips(tr); });
  if (S.overview) $("#readings").innerHTML = readings(S.overview);
  loadLog();
  api("/brain", { limit: 9 }).then(function (d) { $("#newfacts").innerHTML = d.facts.length ? d.facts.map(factRow).join("") : '<div class="empty">Nothing distilled yet. Run <code>opengate distill</code>.</div>'; });
}
function chips(tr) {
  var box = $("#agentchips"); if (!box) return;
  box.innerHTML = tr.lanes.filter(function (l) { return l.agent !== "other"; }).slice(0, 4).map(function (l) { return '<button class="chip" data-agent="' + esc(l.agent) + '" aria-pressed="' + (S.logAgent === l.agent) + '">' + esc(l.agent) + "</button>"; }).join(" ");
}
document.addEventListener("click", function (e) {
  var c = e.target.closest("[data-agent]"); if (c) { S.logAgent = S.logAgent === c.dataset.agent ? null : c.dataset.agent; chips(S.trace); loadLog(); }
  if (e.target.closest("#clearwin")) { S.win = null; loadLog(); }
  var f = e.target.closest("[data-fact]"); if (f) openFact(Number(f.dataset.fact));
});

/* ---------------- drawer: a fact and its receipts ---------------- */
function openFact(id) {
  var d = $("#drawer");
  d.innerHTML = '<header><h2>Fact #' + id + '</h2><button class="iconbtn" id="dclose" aria-label="Close">' + ICON.close + '</button></header><div class="body"><div class="skel"></div><div class="skel"></div></div>';
  d.classList.add("open"); d.setAttribute("aria-hidden", "false");
  $$(".fact").forEach(function (x) { x.setAttribute("aria-selected", String(Number(x.dataset.fact) === id)); });
  document.body.classList.add("drawer-open"); if (S.trace && S.view === "readout") drawTrace(S.trace, false);
  api("/why", { id: id }).then(function (w) {
    if (w.error) { $(".body", d).innerHTML = '<div class="empty">' + esc(w.error) + "</div>"; return; }
    var meta = w.fact;
    S.drawerFact = { id: id, golden: meta ? meta.golden : false };
    S.receipts = w.events;
    var tr = S.trace, inside = 0;
    var rec = w.events.map(function (e) {
      var inr = tr && Date.parse(e.ts) >= Date.parse(tr.from); if (inr) inside++;
      return '<div class="receipt' + (inr ? "" : " out") + '" data-rid="' + e.id + '"><div class="s">' + esc(e.summary) + '</div><div class="meta"><span class="num">#' + e.id + "</span><span>" + esc(dayhm(e.ts)) + "</span><span>" + esc(e.tool || e.agent) + '</span><span class="mono">' + esc(tail(e.cwd)) + "</span></div></div>";
    }).join("");
    $(".body", d).innerHTML = '<div class="meta">' + (meta && meta.golden ? '<span class="tag gold">golden rule</span>' : "") + "<span>" + esc(w.fact.kind) + "</span>" + (meta ? "<span>confidence " + meta.confidence.toFixed(2) + "</span><span>known " + ago(meta.knownAt || meta.createdAt) + "</span><span>valid from #" + meta.validFrom.event + " · " + esc(dayhm(meta.validFrom.ts)) + "</span>" + (meta.invalidatedBy ? "<span>invalidated by #" + meta.invalidatedBy.event + " · " + esc(dayhm(meta.invalidatedBy.ts)) + "</span>" : "") : "") + '<span class="mono">' + esc(tail(w.fact.scope)) + "</span></div>"
      + '<p class="claim">' + esc(w.fact.content) + "</p>"
      + '<div class="bar" style="margin:14px 0 4px"><h3 style="margin:0">Receipts</h3><span class="sub">' + w.events.length + " event" + (w.events.length === 1 ? "" : "s") + (tr ? " · " + inside + " inside the trace window" : "") + "</span></div>"
      + (rec || '<div class="empty">No receipts — a fact without a source should not exist here.</div>')
      + '<div class="actions">' + (S.drawerFact.golden ? '<button class="btn ghost" data-do="demote">Remove golden rule</button>' : '<button class="btn ghost" data-do="promote">Make golden rule</button>')
      + '<button class="btn ghost" data-do="correct">Correct…</button><button class="btn ghost" data-do="retire">Retire into…</button></div><div id="factform"></div>';
    if (S.view === "readout" && tr && inside === 0 && w.events.length) $(".body", d).insertAdjacentHTML("beforeend", '<div class="note">These receipts are older than the trace window — switch to 30 d to see them wired.</div>');
    receiptMarks();
  });
}
function closeDrawer() { document.body.classList.remove("drawer-open"); if (S.trace && S.view === "readout") setTimeout(function () { drawTrace(S.trace, false); }, 340); var d = $("#drawer"); d.classList.remove("open"); d.setAttribute("aria-hidden", "true"); S.drawerFact = null; S.receipts = []; $$(".fact").forEach(function (x) { x.setAttribute("aria-selected", "false"); }); receiptMarks(); }
$("#drawer").addEventListener("click", function (e) {
  if (e.target.closest("#dclose")) return closeDrawer();
  var b = e.target.closest("[data-do]"); if (!b || !S.drawerFact) return;
  var id = S.drawerFact.id, form = $("#factform");
  if (b.dataset.do === "promote" || b.dataset.do === "demote") {
    act({ op: b.dataset.do === "promote" ? "rule.promote" : "rule.demote", id: id }).then(done);
  } else if (b.dataset.do === "correct") {
    form.innerHTML = '<div class="form"><label class="lb" for="cst">Corrected statement</label><textarea id="cst">' + esc($(".claim").textContent) + '</textarea><label class="lb" for="cwhy">Why (kept with the receipt)</label><input class="plain" id="cwhy" placeholder="e.g. the build script changed on 24.09"><div class="actions"><button class="btn" data-do="correct-go">Record correction</button></div></div>';
    $("#cst").focus();
  } else if (b.dataset.do === "correct-go") {
    act({ op: "fact.correct", id: id, statement: $("#cst").value, because: $("#cwhy").value }).then(done);
  } else if (b.dataset.do === "retire") {
    form.innerHTML = '<div class="form"><label class="lb" for="rnew">The fact that replaces #' + id + '</label><input class="plain" id="rnew" inputmode="numeric" placeholder="fact number, e.g. 680"><label class="lb" for="rwhy">Why</label><input class="plain" id="rwhy" placeholder="duplicate of the newer fact"><div class="actions"><button class="btn sigbtn" data-do="retire-go">Retire #' + id + "</button></div></div>";
    $("#rnew").focus();
  } else if (b.dataset.do === "retire-go") {
    act({ op: "fact.supersede", oldId: id, newId: Number($("#rnew").value), because: $("#rwhy").value }).then(done);
  }
  function done(r) { toast(r.message, !r.ok); if (r.ok) { if (r.id && r.id !== id && (b.dataset.do === "correct-go")) openFact(r.id); else openFact(id); refreshSoft(); } }
});
document.addEventListener("keydown", function (e) {
  if (e.key === "Escape" && S.drawerFact) closeDrawer();
  if (e.key === "/" && !/input|textarea|select/i.test(document.activeElement.tagName)) { var q = $("#q"); if (q) { e.preventDefault(); q.focus(); } else { go("brain"); setTimeout(function () { var q2 = $("#q"); if (q2) q2.focus(); }, 60); e.preventDefault(); } }
});

/* The signature: receipts wired to their events on the trace. */
function receiptMarks() {
  var g = $("#rmarks"), wires = $("#wires");
  if (!g) { wires.innerHTML = ""; return; }
  var tr = S.trace, geom = S.traceGeom;
  if (!tr || !geom || !S.receipts.length) { g.innerHTML = ""; wires.innerHTML = ""; return; }
  var ms = [];
  S.receipts.forEach(function (e) {
    if (Date.parse(e.ts) < Date.parse(tr.from)) return;
    var x = xOf(e.ts, tr, geom.w), y = laneY(e.agent);
    ms.push({ id: e.id, x: x, y: y });
  });
  g.innerHTML = ms.map(function (m) { return '<circle cx="' + m.x.toFixed(1) + '" cy="' + m.y + '" r="6.5" fill="none" stroke="var(--signal)" stroke-width="2"/><circle cx="' + m.x.toFixed(1) + '" cy="' + m.y + '" r="2" fill="var(--signal)"/>'; }).join("");
  S.wireMarks = ms; wire();
}
function wire() {
  var wires = $("#wires"), svg = $("#trace"), d = $("#drawer");
  if (!svg || !S.wireMarks || !S.wireMarks.length || !d.classList.contains("open") || window.innerWidth <= 820) { wires.innerHTML = ""; return; }
  var r = svg.getBoundingClientRect(), g = S.traceGeom, sx = r.width / g.w, sy = r.height / g.h, dr = d.getBoundingClientRect();
  var paths = [];
  S.wireMarks.forEach(function (m, k) {
    var el = d.querySelector('[data-rid="' + m.id + '"]'); if (!el) return;
    var er = el.getBoundingClientRect(); if (er.bottom < dr.top + 40 || er.top > dr.bottom) return;
    var x1 = dr.left, y1 = er.top + 17, x2 = r.left + m.x * sx, y2 = r.top + m.y * sy;
    if (y2 < 48 || y2 > window.innerHeight) return;
    var mid = x1 - 22 - k * 7;
    paths.push('<path d="M' + x1 + " " + y1 + "H" + mid + "V" + y2 + "H" + (x2 + 7) + '"/><circle cx="' + x1 + '" cy="' + y1 + '" r="2.5"/>');
  });
  wires.innerHTML = paths.join("");
}
var wq = false;
function wireSoon() { if (wq) return; wq = true; requestAnimationFrame(function () { wq = false; wire(); }); }
window.addEventListener("scroll", wireSoon, true);
window.addEventListener("resize", function () { if (S.trace && S.view === "readout") drawTrace(S.trace, false); wireSoon(); });

/* ---------------- brain ---------------- */
var BQ = { q: "", kind: "", sort: "new", golden: false, offset: 0 };
function viewBrain() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Brain</h2><span class="sub" id="bsub"></span></div><section class="sheet"><div class="toolbar"><label class="field">' + ICON.search + '<input id="q" placeholder="Search facts — press / from anywhere" value="' + esc(BQ.q) + '" autocomplete="off"></label><span id="kinds"></span><button class="chip" id="gold" aria-pressed="' + BQ.golden + '">golden only</button> <button class="chip" id="sup" aria-pressed="' + !!BQ.sup + '">superseded history</button><span class="grow" style="flex:1"></span><select id="sort" style="width:auto"><option value="new">newest first</option><option value="confidence">most confident</option><option value="receipts">most receipts</option></select></div><div id="blist"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div></section>';
  $("#sort").value = BQ.sort;
  var t; $("#q").addEventListener("input", function (e) { clearTimeout(t); t = setTimeout(function () { BQ.q = e.target.value; BQ.offset = 0; loadBrain(); }, 160); });
  $("#sort").addEventListener("change", function (e) { BQ.sort = e.target.value; BQ.offset = 0; loadBrain(); });
  $("#sup").addEventListener("click", function (e) { BQ.sup = !BQ.sup; e.target.setAttribute("aria-pressed", String(BQ.sup)); loadBrain(); });
  $("#gold").addEventListener("click", function (e) { BQ.golden = !BQ.golden; e.target.setAttribute("aria-pressed", String(BQ.golden)); BQ.offset = 0; loadBrain(); });
  loadBrain();
}
function supRow(f) {
  return '<div class="fact" data-fact="' + f.id + '"><p><span class="tag">superseded</span> ' + esc(f.content) + '</p><div class="meta"><span class="num">#' + f.id + "</span><span>" + esc(f.kind) + "</span><span>" + f.sources + " receipt" + (f.sources === 1 ? "" : "s") + "</span><span>" + ago(f.createdAt) + "</span>" + (f.supersededBy ? '<span>→ replaced by <b>#' + f.supersededBy.id + "</b>: " + esc(f.supersededBy.content) + "</span>" : "<span>invalidated, no replacement</span>") + "</div></div>";
}
function loadBrain(append) {
  if (BQ.sup) {
    api("/brain-superseded", { q: BQ.q }).then(function (d) {
      $("#bsub").textContent = n(d.total) + " superseded";
      $("#kinds").innerHTML = "";
      $("#blist").innerHTML = d.facts.length ? d.facts.map(supRow).join("") : '<div class="empty">Nothing superseded' + (BQ.q ? " matches." : " yet.") + "</div>";
    });
    return;
  }
  api("/brain", { q: BQ.q, kind: BQ.kind, sort: BQ.sort, golden: BQ.golden ? 1 : "", limit: 80, offset: BQ.offset }).then(function (d) {
    $("#bsub").textContent = n(d.total) + " standing" + (BQ.q || BQ.kind || BQ.golden ? " match" : "");
    $("#kinds").innerHTML = ['', "fact", "structure", "open_thread", "preference"].map(function (k) { return '<button class="chip" data-kind="' + k + '" aria-pressed="' + (BQ.kind === k) + '">' + (k ? esc(k.replace("_", " ")) + ' <span class="faint">' + n(d.kinds[k] || 0) + "</span>" : "all") + "</button>"; }).join(" ");
    var html = d.facts.map(factRow).join("");
    var list = $("#blist");
    if (append) { var more = $("#bmore"); if (more) more.remove(); list.insertAdjacentHTML("beforeend", html); }
    else list.innerHTML = html || '<div class="empty">No fact matches. The ledger may still hold it — try <code>opengate search</code>.</div>';
    if (BQ.offset + d.facts.length < d.total) list.insertAdjacentHTML("beforeend", '<button class="more" id="bmore">Show more · ' + n(d.total - BQ.offset - d.facts.length) + " left</button>");
  });
}
document.addEventListener("click", function (e) {
  var k = e.target.closest("[data-kind]"); if (k) { BQ.kind = k.dataset.kind; BQ.offset = 0; loadBrain(); }
  if (e.target.closest("#bmore")) { BQ.offset += 80; loadBrain(true); }
});

/* ---------------- gate ---------------- */
function viewGate() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Gate</h2><span class="sub">every decision it made, newest first</span><span class="grow"></span><button class="chip" id="onlyhot" aria-pressed="' + !!S.onlyHot + '">only denied and asked</button></div><section class="sheet" id="gl"><div class="skel"></div><div class="skel"></div></section>';
  $("#onlyhot").addEventListener("click", function () { S.onlyHot = !S.onlyHot; viewGate(); });
  api("/gate").then(function (d) {
    var rows = d.decisions.filter(function (g) { return !S.onlyHot || g.decision !== "allow"; });
    $("#gl").innerHTML = rows.length ? "<table><tr><th>when</th><th>decision</th><th>call</th><th>policy</th><th>mode</th></tr>" + rows.map(function (g) {
      var hot = g.decision !== "allow";
      return '<tr><td class="num" style="white-space:nowrap">' + esc(dayhm(g.ts)) + '</td><td><span class="' + (hot ? "sig" : "dim") + '" style="font-weight:650">' + esc(g.decision) + '</span></td><td><div class="mono" style="overflow-wrap:anywhere">' + esc(g.summary) + '</div><div class="faint" style="font-size:11px">' + esc(g.reason) + '</div></td><td class="dim">' + esc(g.policy) + '</td><td class="dim">' + esc(g.mode || "—") + "</td></tr>";
    }).join("") + "</table>" : '<div class="empty">The gate has not decided anything yet.</div>';
  });
}

/* ---------------- sessions ---------------- */
function viewSessions() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Sessions</h2><span class="sub">newest first · click one to read its events</span></div><div class="cols" style="grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)"><section class="sheet" id="sl"><div class="skel"></div></section><section class="sheet" id="se"><div class="empty">Pick a session to read what happened in it.</div></section></div>';
  api("/timeline").then(function (d) {
    $("#sl").innerHTML = d.sessions.length ? '<table><tr><th>session</th><th>last</th><th class="n">events</th><th class="n">gate</th><th class="n">notes</th><th>agents</th></tr>' + d.sessions.map(function (s) {
      return '<tr class="click" data-sess="' + esc(s.session) + '"><td class="mono">' + esc(s.session) + '</td><td class="dim">' + ago(s.last) + '</td><td class="n">' + n(s.events) + '</td><td class="n">' + (s.gate || "") + '</td><td class="n">' + (s.notes || "") + '</td><td class="dim">' + esc(s.agents.join(", ")) + "</td></tr>";
    }).join("") + "</table>" : '<div class="empty">No sessions recorded.</div>';
  });
}
document.addEventListener("click", function (e) {
  var s = e.target.closest("[data-sess]"); if (!s) return;
  $$("[data-sess]").forEach(function (x) { x.style.background = ""; }); s.style.background = "var(--signal-wash)";
  $("#se").innerHTML = '<div class="skel"></div><div class="skel"></div>';
  api("/events", { session: s.dataset.sess, limit: 150 }).then(function (d) {
    $("#se").innerHTML = '<div class="bar pad" style="margin:0;padding-bottom:6px"><h2 class="mono" style="font-size:13.5px">' + esc(s.dataset.sess) + '</h2><span class="sub">' + d.events.length + " newest events</span></div>" + d.events.map(function (x) { return logRow(x, false); }).join("");
  });
});

/* ---------------- work ---------------- */
function viewWork() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Work</h2><span class="sub">what is left, what was decided, what was rough — every entry receipted</span></div><div class="cols"><div><section class="sheet"><div class="bar pad" style="margin:0"><h3 style="margin:0">Open todos</h3></div><div id="todos"><div class="skel"></div></div></section><section class="sheet"><div class="bar pad" style="margin:0"><h3 style="margin:0">Decisions</h3></div><div id="decisions"></div></section></div>'
    + '<div><section class="sheet pad"><h3>Record a decision</h3><label class="lb" for="dwhat">What was decided</label><input class="plain" id="dwhat" placeholder="e.g. the panel stays on 127.0.0.1 only"><label class="lb" for="dwhy">Because</label><textarea id="dwhy" placeholder="the reason is the point — it stops the same argument next month"></textarea><div class="actions"><button class="btn" id="dgo">Record decision</button></div></section>'
    + '<section class="sheet pad"><h3>Leave a note</h3><label class="lb" for="nkind">Kind</label><select id="nkind"><option>friction</option><option>bug</option><option>improvement</option><option>idea</option><option>praise</option></select><label class="lb" for="ntext">What happened</label><textarea id="ntext" placeholder="what was rougher than it should have been"></textarea><div class="actions"><button class="btn ghost" id="ngo">Save note</button></div></section>'
    + '<section class="sheet"><div class="bar pad" style="margin:0"><h3 style="margin:0">Recent notes</h3></div><div id="notes"></div></section></div></div>';
  $("#dgo").addEventListener("click", function () { act({ op: "decide", what: $("#dwhat").value, because: $("#dwhy").value }).then(function (r) { toast(r.message, !r.ok); if (r.ok) viewWork(); }); });
  $("#ngo").addEventListener("click", function () { act({ op: "note.add", kind: $("#nkind").value, content: $("#ntext").value }).then(function (r) { toast(r.message, !r.ok); if (r.ok) viewWork(); }); });
  api("/work").then(function (d) {
    $("#todos").innerHTML = d.todos.length ? d.todos.map(function (t) {
      return '<div class="fact clamp" style="cursor:default;display:flex;gap:12px;align-items:flex-start"><div style="flex:1;min-width:0"><p title="click to expand">' + esc(t.content) + '</p><div class="meta"><span class="num">#' + t.id + "</span><span>" + ago(t.createdAt) + "</span>" + (t.stale ? '<span class="sig">a source file changed since</span>' : "") + '</div></div><button class="btn ghost" data-close="' + t.id + '">Close</button></div>';
    }).join("") : '<div class="empty">Nothing left open.</div>';
    $("#decisions").innerHTML = d.decisions.length ? d.decisions.map(function (x) { return '<div class="fact" style="cursor:default"><p>' + esc(x.content) + '</p><div class="meta"><span class="num">#' + x.id + "</span><span>" + ago(x.createdAt) + "</span></div></div>"; }).join("") : '<div class="empty">No decisions recorded.</div>';
    $("#notes").innerHTML = d.notes.length ? d.notes.map(function (x) { return '<div class="fact" style="cursor:default"><p><span class="tag">' + esc(x.kind) + "</span> " + esc(x.content) + '</p><div class="meta"><span class="num">#' + x.id + "</span><span>" + ago(x.createdAt) + "</span></div></div>"; }).join("") : '<div class="empty">No notes yet.</div>';
  });
}
document.addEventListener("click", function (e) {
  var cl = e.target.closest(".clamp p"); if (cl) cl.closest(".clamp").classList.toggle("full");
  var c = e.target.closest("[data-close]"); if (!c) return; c.disabled = true;
  act({ op: "todo.close", id: Number(c.dataset.close) }).then(function (r) { toast(r.message, !r.ok); if (r.ok) { viewWork(); refreshSoft(); } else c.disabled = false; });
});

/* ---------------- spend & waste ---------------- */
function viewSpend() {
  var o = S.overview, v = $("#view");
  if (!o) { v.innerHTML = '<div class="skel"></div>'; return; }
  v.innerHTML = '<div class="bar"><h2>Spend &amp; waste</h2><span class="sub">last 7 days · from the lanes’ own receipts and the ledger</span></div><div class="cols">'
    + '<section class="sheet"><div class="bar pad" style="margin:0"><h3 style="margin:0">What each lane cost</h3></div>' + (o.lanes.length ? '<table><tr><th>lane</th><th class="n">runs</th><th class="n">failed</th><th class="n">tokens</th><th class="n">dollars</th></tr>' + o.lanes.map(function (l) { return "<tr><td><b>" + esc(l.lane) + '</b><div class="faint" style="font-size:11px">' + esc(l.providers.join(", ")) + '</div></td><td class="n">' + l.runs + '</td><td class="n' + (l.failed ? " sig" : "") + '">' + (l.failed || "") + '</td><td class="n">' + (l.tokens == null ? "—" : n(l.tokens)) + '</td><td class="n">' + (l.costUsd == null ? "—" : "$" + l.costUsd.toFixed(2)) + "</td></tr>"; }).join("") + "</table>" : '<div class="empty">No lane reported spend this week.</div>') + '<div class="note pad" style="margin:0">— means the lane did not report it. A subscription lane prints tokens, not dollars.</div></section>'
    + '<section class="sheet"><div class="bar pad" style="margin:0"><h3 style="margin:0">Work that got repeated</h3><span class="sub">' + (o.waste.rate * 100).toFixed(1) + "% of " + n(o.waste.analysable) + " reads and searches</span></div>" + (o.waste.top.length ? '<table><tr><th>target</th><th class="n">calls</th><th class="n">repeats</th><th class="n">~tokens</th></tr>' + o.waste.top.map(function (w) { return '<tr><td><div class="mono" style="overflow-wrap:anywhere">' + esc(tail(w.target)) + '</div><div class="faint" style="font-size:11px">' + esc(w.kind) + " · " + esc(w.agents.join(", ")) + '</div></td><td class="n">' + w.total + '</td><td class="n">' + w.redundant + '</td><td class="n">' + n(w.estTokens) + "</td></tr>"; }).join("") + "</table>" : '<div class="empty">Nothing repeated this week.</div>') + '<div class="note pad" style="margin:0">Full report: <code>opengate waste</code>. Settle an item with <code>opengate ack</code>.</div></section></div>';
}

/* ---------------- history / gate report / health (kept from the first panel) ---------------- */
function viewHistory() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>History</h2><span class="sub">what a fact used to say · what a file used to be</span></div><section class="sheet"><div class="toolbar"><label class="field">' + ICON.search + '<input id="hq" placeholder="fact id, words of a fact, or a file path" autocomplete="off"></label><button class="btn" id="hgo">Look up</button></div><div id="hout"><div class="empty">A fact id, some words of a fact, or a file path.</div></div></section>';
  function look() {
    var q = $("#hq").value.trim(); if (!q) return;
    var isPath = q.indexOf("/") >= 0 || /\.[a-z0-9]+$/i.test(q);
    api("/history", isPath ? { file: q } : { fact: q }).then(function (d) {
      var out = $("#hout");
      if (d.error) { out.innerHTML = '<div class="empty">' + esc(d.error) + "</div>"; return; }
      if (d.chain) { out.innerHTML = d.chain.map(function (l) { return '<div class="fact" style="cursor:default"><div class="meta"><span class="num">#' + l.id + "</span><span>" + esc(l.kind) + "</span><span>" + (l.supersededBy != null ? "replaced by #" + l.supersededBy : '<b class="ok">current</b>') + "</span></div><p>" + esc(l.content) + "</p>" + l.receipts.map(function (r) { return '<div class="meta"><span class="num">#' + r.id + "</span><span>" + esc(dayhm(r.ts)) + "</span><span>" + esc(r.agent) + " " + esc(r.tool || "") + '</span><span class="mono">' + esc(r.summary) + "</span></div>"; }).join("") + "</div>"; }).join(""); return; }
      out.innerHTML = d.changes.length ? d.changes.map(function (c) { return '<div class="fact" style="cursor:default"><div class="meta"><span class="num">#' + c.id + "</span><span>" + esc(dayhm(c.ts)) + "</span><span>" + esc(c.agent) + " " + esc(c.tool || "") + "</span></div>" + (c.kind === "edit" ? '<pre class="diff">- ' + esc(c.old) + "\n+ " + esc(c.new) + "</pre>" : c.kind === "write" ? '<div class="note">full write, ' + c.chars + " chars (content not replayed)</div>" : '<div class="note">content truncated at ingest</div>') + "</div>"; }).join("") : '<div class="empty">No recorded change — only Edit and Write calls count.</div>';
    });
  }
  $("#hgo").addEventListener("click", look); $("#hq").addEventListener("keydown", function (e) { if (e.key === "Enter") look(); }); $("#hq").focus();
}
function viewGatereport() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Gate report</h2><span class="sub">30 days · by mode and rule</span></div><section class="sheet" id="gr"><div class="skel"></div></section>';
  api("/gate-report", { days: 30 }).then(function (r) {
    if (!r.total) { $("#gr").innerHTML = '<div class="empty">No gate decisions in 30 days.</div>'; return; }
    $("#gr").innerHTML = '<div class="pad">' + line("decisions", n(r.total)) + line("asks that never reached a person", n(r.silentDenies), r.silentDenies ? "sig" : "")
      + (r.anomalies || []).map(function (a) { return '<div class="note sig">' + esc(a.mode) + " · ask became deny × " + a.n + " — an ask should reach you in this mode</div>"; }).join("") + "</div>"
      + '<table><tr><th>mode</th><th>policy</th><th>decision</th><th class="n">n</th></tr>' + r.byOutcome.map(function (x) { return "<tr><td>" + esc(x.mode) + "</td><td>" + esc(x.policy) + '</td><td class="' + (x.decision === "allow" ? "" : "sig") + '">' + esc(x.decision) + '</td><td class="n">' + x.n + "</td></tr>"; }).join("") + "</table>"
      + (r.byRule.length ? '<div class="pad"><h3>Rules that fired</h3>' + r.byRule.map(function (x) { return line(esc(x.rule), n(x.n)); }).join("") + "</div>" : "");
  });
}
function viewHealth() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Health</h2></div><section class="sheet pad" id="hl"><div class="skel"></div></section>';
  api("/health").then(function (d) {
    var c = d.chain;
    $("#hl").innerHTML = line("hash chain", c.ok ? '<span class="ok">intact</span>' : '<span class="sig">BROKEN at #' + c.brokenAtId + "</span>") + line("events", n(c.count)) + line("facts", n(d.facts)) + line("golden rules", n(d.golden)) + line("notes", n(d.notes)) + line("last event", ago(d.lastEvent))
      + '<div class="note">Tamper-<b>evident</b>, not tamper-proof: the agent runs as you, so the chain shows that a row was changed — it cannot stop the change. <code>opengate verify</code> checks it; <code>opengate doctor</code> checks everything else.</div>';
  });
}


/* ---------------- approvals page ---------------- */
function viewApprovals() {
  $("#view").innerHTML = '<div class="bar"><h2>Approvals</h2><span class="sub">answer the gate from here — silence is a deny</span></div><section class="sheet pad" id="apg"></section>';
  drawApprovalsPage();
}
function drawApprovalsPage() {
  var box = $("#apg"); if (!box) return;
  var rec = ASK.recent || [];
  box.innerHTML = '<div class="note" style="margin:0 0 10px">' + (ASK.pending.length ? ASK.pending.length + " waiting at the top of the page — Approve or Deny each one." : "Nothing is waiting. A Claude Code <code>ask</code> in auto mode, or a deferred Hermes approval (10-minute window), shows up here and at the top of every view while this panel is open.") + '</div>'
    + '<h3>Recently answered</h3>' + (rec.length ? '<table><tr><th>asked</th><th>call</th><th>harness</th><th>answer</th><th>via</th></tr>' + rec.map(function (r) {
      return '<tr><td class="num">' + esc(dayhm(r.askedAt)) + '</td><td><div class="mono" style="overflow-wrap:anywhere">' + esc(r.toolName) + " · " + esc(r.summary) + '</div></td><td class="dim">' + esc(r.harness || "claude-code") + '</td><td class="' + (r.decision === "approve" ? "ok" : "sig") + '">' + esc(r.decision) + '</td><td class="dim">' + esc(r.via) + "</td></tr>";
    }).join("") + "</table>" : '<div class="empty">No answered requests yet.</div>');
}

/* ---------------- policy replay ---------------- */
function viewReplay() {
  $("#view").innerHTML = '<div class="bar"><h2>Policy replay</h2><span class="sub">which past calls would change verdict under a candidate policy — nothing is saved or adopted</span></div>'
    + '<section class="sheet pad"><label class="dim" for="rp">Candidate policy (JSON)</label><textarea id="rp" spellcheck="false" style="width:100%;min-height:180px;font-family:var(--num);font-size:12.5px;margin:6px 0;background:var(--paper-2);color:var(--ink);border:1px solid var(--rule);border-radius:7px;padding:8px" placeholder="{&quot;default&quot;:&quot;ask&quot;,&quot;rules&quot;:[ ... ]}"></textarea>'
    + '<div class="toolbar"><input type="file" id="rf" accept=".json,application/json"><label class="dim">last <input id="rd" type="number" min="1" max="365" value="30" style="width:60px"> days</label><span class="grow"></span><button class="btn" id="rgo">Replay</button></div></section><section class="sheet pad" id="rout"><div class="empty">Paste or upload a candidate, then Replay.</div></section>';
  $("#rf").addEventListener("change", function (e) { var f = e.target.files[0]; if (!f) return; var r = new FileReader(); r.onload = function () { $("#rp").value = String(r.result || ""); }; r.readAsText(f); });
  $("#rgo").addEventListener("click", function () {
    var b = $("#rgo"); b.disabled = true; $("#rout").innerHTML = '<div class="skel"></div>';
    fetch("/api/replay", { method: "POST", headers: { "content-type": "application/json", "x-opengate-token": T }, body: JSON.stringify({ policy: $("#rp").value, days: Number($("#rd").value) || 30 }) })
      .then(function (r) { return r.json(); }).then(function (d) { b.disabled = false; drawReplay(d); }).catch(function () { b.disabled = false; $("#rout").innerHTML = '<div class="empty sig">request failed</div>'; });
  });
}
function drawReplay(d) {
  var o = $("#rout");
  if (!d.ok) { o.innerHTML = '<div class="sig" style="font-weight:650">' + esc(d.message) + "</div>" + (d.problems || []).map(function (p) { return '<div class="dim">' + esc(p) + "</div>"; }).join(""); return; }
  var r = d.report;
  o.innerHTML = line("calls replayed", n(r.calls) + " over " + d.days + " days") + line("verdict changes", '<b class="' + (r.changed ? "sig" : "") + '">' + n(r.changed) + "</b>") + line("looser than today", '<b class="' + (r.loosened ? "sig" : "") + '">' + n(r.loosened) + "</b>")
    + line("rate guards (candidate)", r.rate.candidate.deny + " deny, " + r.rate.candidate.ask + " ask") + line("not recoverable", n(r.skipped) + " skipped · " + n(r.approx) + " rebuilt from summary")
    + (d.problems.length ? '<div class="note">' + d.problems.map(esc).join("<br>") + "</div>" : "")
    + (r.transitions.length ? '<table style="margin-top:10px"><tr><th>from → to</th><th class="n">calls</th><th>examples</th></tr>' + r.transitions.map(function (t) {
      return "<tr><td><b>" + esc(t.from) + " → " + esc(t.to) + "</b>" + (t.loosens ? ' <span class="sig">⚠ loosens</span>' : "") + '</td><td class="n">' + n(t.n) + "</td><td>" + t.examples.map(function (x) { return '<div class="mono" style="overflow-wrap:anywhere">#' + x.eventId + " " + esc(x.text) + "</div>"; }).join("") + "</td></tr>";
    }).join("") + "</table>" : '<div class="empty">No past call would be decided differently.</div>')
    + '<div class="note">Not replayed: budget (<code>when</code>) and file-content rules. Policy hash ' + esc(d.hash) + ". To adopt it, copy the file over your home policy yourself.</div>";
}

/* ---------------- status (mirrors the MCP status tool) ---------------- */
function viewStatus() {
  $("#view").innerHTML = '<div class="bar"><h2>Status</h2><span class="sub">the same rows as the MCP <code>status</code> tool</span></div><section class="sheet pad" id="stt"><div class="skel"></div></section>';
  api("/status").then(function (d) {
    $("#stt").innerHTML = d.rows.map(function (r) { return line(r.label, esc(r.value)); }).join("") + '<div class="note">Scope: <span class="mono">' + esc(d.scope) + "</span> · " + (d.watched ? "a panel is watching for approvals" : "no panel presence registered") + ".</div>";
  });
}

/* ---------------- approvals: the gate asking from auto mode ---------------- */
var ASK = { pending: [], skew: 0 };
function pollApprovals() {
  api("/approvals", { watch: 1 }).then(function (d) {
    ASK.skew = d.now - Date.now(); ASK.pending = d.pending || []; ASK.recent = d.recent || []; drawApprovals(); if (S.view === "approvals") drawApprovalsPage();
  }).catch(function () {});
}
function drawApprovals() {
  var box = $("#approvals"), w = $("#waiting"), n2 = ASK.pending.length;
  w.className = "waiting" + (n2 ? " on" : ""); w.textContent = n2 ? n2 + " waiting" : "";
  document.title = (n2 ? "(" + n2 + ") " : "") + "Golden Gate — readout";
  var have = {}; $$(".ask", box).forEach(function (el) { have[el.dataset.nonce] = el; });
  ASK.pending.forEach(function (a) {
    if (have[a.nonce]) { delete have[a.nonce]; return; }
    box.insertAdjacentHTML("beforeend", '<div class="ask" data-nonce="' + esc(a.nonce) + '" role="alertdialog" aria-label="The gate is asking"><div><h3>' + (a.harness === "team" ? "A teammate's agent is waiting for the team approval — your answer is signed with your key and sent to the hub" : a.deferred ? "A deferred approval — the agent was blocked and is not waiting; approving lets the identical call pass once" : "The gate is asking — an agent in a mode with no dialog wants to run this") + '</h3><div class="call">' + esc(a.toolName) + " · " + esc(a.summary) + '</div><div class="why">' + esc(a.reason) + (a.risk ? " · judge " + esc(a.risk) : "") + '</div><div class="meta"><span class="chip">' + esc(a.harness || "claude-code") + '</span>' + (a.hub ? '<span class="chip">hub ' + esc(a.hub) + '</span>' : '') + '</div></div><div class="clock" data-exp="' + a.expiresAt + '" data-total="' + Math.max(1000, a.expiresAt - Date.parse(a.ts)) + '"><span></span><i></i></div><div class="btns"><button class="btn ghost" data-ans="deny">Deny</button><button class="btn sigbtn" data-ans="approve">Approve</button></div></div>');
  });
  Object.keys(have).forEach(function (k) { have[k].remove(); });
  tickClocks();
}
function tickClocks() {
  var now = Date.now() + ASK.skew;
  $$(".ask .clock").forEach(function (c) {
    var left = Math.max(0, Number(c.dataset.exp) - now), s = Math.ceil(left / 1000);
    c.querySelector("span").textContent = (s >= 120 ? Math.floor(s / 60) + "m " + (s % 60) + "s" : s + "s") + " — silence is a deny";
    c.querySelector("i").style.width = Math.min(100, left / Number(c.dataset.total || 90000) * 100) + "%";
  });
}
$("#approvals").addEventListener("click", function (e) {
  var b = e.target.closest("[data-ans]"); if (!b) return; var card = b.closest(".ask");
  $$("button", card).forEach(function (x) { x.disabled = true; });
  act({ op: "approval.decide", nonce: card.dataset.nonce, decision: b.dataset.ans }).then(function (r) { toast(r.message, !r.ok); card.remove(); pollApprovals(); });
});
$("#waiting").addEventListener("click", function () { window.scrollTo({ top: 0, behavior: "smooth" }); });

/* ---------------- live: who is working right now ---------------- */
function viewLive() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Live</h2><span class="sub">sessions active in the last 20 minutes · refreshes every 5 s</span></div><div class="cols" style="grid-template-columns:minmax(0,1.5fr) minmax(0,1fr)"><section class="sheet" id="lsess"><div class="skel"></div><div class="skel"></div></section><div><section class="sheet"><div class="bar pad" style="margin:0"><h3 style="margin:0">Open runs</h3></div><div id="lruns"></div></section><section class="sheet pad"><h3>Asks from auto mode</h3><div class="note" id="lask"></div></section></div></div>';
  loadLive(); clearInterval(viewLive.h); viewLive.h = setInterval(function () { if (S.view === "live") loadLive(); else clearInterval(viewLive.h); }, 5000);
}
function loadLive() {
  api("/live").then(function (d) {
    var box = $("#lsess"); if (!box) return;
    box.innerHTML = d.sessions.length ? d.sessions.map(function (s) {
      var mx = Math.max.apply(null, s.perMin.concat([1]));
      return '<div class="sess"><div class="hd"><b>' + esc(s.agent) + '</b><span class="mono">' + esc(s.session) + '</span><span class="mono faint">' + esc(tail(s.cwd)) + '</span><span class="grow" style="flex:1"></span><span class="dim">' + n(s.events) + " events · last " + ago(s.last) + '</span></div><div class="mins" aria-label="events per minute, last 20 minutes">' + s.perMin.map(function (c) { return '<span class="' + (c ? "" : "z") + '" style="height:' + (c ? Math.max(12, c / mx * 100) : 8) + '%" title="' + c + ' events"></span>'; }).join("") + "</div>"
        + s.recent.slice(0, 3).map(function (e) { return '<div class="meta"><span class="num">' + hm(e.ts) + "</span><span>" + esc(e.type === "PostToolUse" ? (e.tool || "tool") : e.type) + '</span><span class="dim" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:70ch">' + esc(e.summary) + "</span></div>"; }).join("") + "</div>";
    }).join("") : '<div class="empty">No agent has done anything in the last ' + d.minutes + " minutes.</div>";
    $("#lruns").innerHTML = d.workflows.length ? d.workflows.map(flowRow).join("") : '<div class="empty">No run is open. Start one with <code>opengate todo --plan</code>.</div>';
    $("#lask").innerHTML = d.approvals.length ? d.approvals.length + " waiting above." : "None waiting. When an agent in auto mode hits an ask, it appears at the top of every view while this panel is open — silence is a deny.";
  });
}
function flowRow(w) {
  return '<div class="sess"><div class="hd"><b>' + esc(w.name) + '</b><span class="num faint">w#' + w.id + '</span><span class="step ' + esc(w.status) + '">' + esc(w.status) + '</span><span class="grow" style="flex:1"></span><span class="dim">' + ago(w.updatedAt) + '</span></div><div class="steps" style="margin-top:8px">' + w.steps.map(function (s) {
    return '<span class="step ' + esc(s.status) + '" title="' + esc(s.kind + " · " + (s.lane || "manual") + " · " + s.title) + '">' + s.idx + " " + esc(s.lane || "manual") + (s.tokens != null ? " · " + n(s.tokens) + " tok" : "") + (s.costUsd != null ? " · $" + s.costUsd.toFixed(2) : "") + "</span>";
  }).join("") + "</div></div>";
}

/* ---------------- runs: workflows and reports ---------------- */
function viewRuns() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Runs</h2><span class="sub">workflows, their lanes and what each step cost · the reports on record</span></div><div class="cols"><section class="sheet" id="rflows"><div class="skel"></div></section><section class="sheet" id="rreps"><div class="skel"></div></section></div>';
  api("/runs").then(function (d) {
    $("#rflows").innerHTML = '<div class="bar pad" style="margin:0"><h3 style="margin:0">Workflows</h3><span class="sub">' + d.workflows.length + "</span></div>" + (d.workflows.length ? d.workflows.map(flowRow).join("") : '<div class="empty">No workflow yet. <code>opengate todo --plan</code> drafts one from open todos; <code>todo --run</code> dispatches it to lanes.</div>');
    $("#rreps").innerHTML = '<div class="bar pad" style="margin:0"><h3 style="margin:0">Reports</h3><span class="sub">by reference, never copied</span></div>' + (d.reports.length ? d.reports.map(function (r) { return '<div class="fact" style="cursor:default"><p>' + esc(r.title) + (r.missing ? ' <span class="tag">missing</span>' : r.stale ? ' <span class="tag">stale</span>' : "") + '</p><div class="meta"><span class="num">#' + r.id + "</span><span>" + ago(r.producedAt) + '</span><span class="mono">' + esc(tail(r.path)) + "</span></div></div>"; }).join("") : '<div class="empty">No reports registered. <code>opengate report add &lt;path&gt;</code></div>');
  });
}

/* ---------------- skill forge ---------------- */
function viewForge() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Skill Forge</h2><span class="sub">skills drafted from repeated work in the ledger — only you promote one</span></div><section class="sheet pad" id="fcensus"><div class="skel"></div></section><section class="sheet" id="fprops"><div class="skel"></div></section>';
  api("/forge").then(function (d) {
    var c = d.census;
    $("#fcensus").innerHTML = line("skills installed", n(c.installed)) + line("ever invoked (seen in the ledger)", n(c.invoked)) + line("never invoked", n(c.installed - c.invoked), c.installed - c.invoked ? "sig" : "")
      + '<div class="note">Skills that are never loaded cost nothing but attention. The forge proposes skills from what actually repeats; after you accept one, its use and outcome are measured here.</div>';
    $("#fprops").innerHTML = d.proposals.length ? d.proposals.map(function (p) {
      var after = p.after && p.after.loads != null ? " · loaded " + p.after.loads + "×" : "";
      return '<div class="sess" data-prop="' + p.id + '"><div class="hd"><b>' + esc(p.name) + '</b><span class="step ' + (p.status === "accepted" ? "done" : p.status === "rejected" ? "abandoned" : "pending") + '">' + esc(p.status) + '</span><span class="faint">' + esc(p.kind) + " · " + p.sessions + " sessions" + esc(after) + '</span></div><p class="dim" style="margin:6px 0">' + esc(p.description) + '</p><div class="note">' + esc(p.evidence) + '</div><details style="margin-top:6px"><summary class="faint" style="cursor:pointer;font-size:12.5px">draft SKILL.md</summary><textarea class="plain" style="min-height:180px;font-family:var(--num);font-size:12.5px">' + esc(p.draft) + "</textarea></details>"
        + (p.status === "proposed" ? '<div class="actions"><button class="btn" data-forge="accept">Accept and install</button><input class="plain" style="max-width:320px" placeholder="why not (kept with the receipt)"><button class="btn ghost" data-forge="reject">Reject</button></div>' : p.skillPath ? '<div class="note mono">' + esc(p.skillPath) + "</div>" : "") + "</div>";
    }).join("") : '<div class="empty">No proposals yet. Run <code>opengate forge propose</code> — it looks for failures and command chains that repeat across three or more sessions.</div>';
  });
}
document.addEventListener("click", function (e) {
  var b = e.target.closest("[data-forge]"); if (!b) return; var box = b.closest("[data-prop]"), id = Number(box.dataset.prop);
  if (b.dataset.forge === "accept") act({ op: "forge.accept", id: id, markdown: $("textarea", box).value }).then(function (r) { toast(r.message, !r.ok); if (r.ok) viewForge(); });
  else { var why = $("input", box).value; act({ op: "forge.reject", id: id, because: why }).then(function (r) { toast(r.message, !r.ok); if (r.ok) viewForge(); }); }
});

/* ---------------- docs ---------------- */
function viewDocs() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Docs</h2><span class="sub">documents stored by content · every revision is a ledger event</span></div><div class="cols" style="grid-template-columns:minmax(0,.8fr) minmax(0,1.4fr)"><section class="sheet" id="dlist"><div class="skel"></div></section><section class="sheet" id="ddoc"><div class="empty">Pick a document.</div></section></div>';
  api("/docs").then(function (d) {
    $("#dlist").innerHTML = d.docs.length ? d.docs.map(function (x) { return '<div class="fact" data-doc="' + x.id + '"><p>' + esc(x.title || tail(x.path)) + '</p><div class="meta"><span class="num">#' + x.id + "</span><span>" + x.revisions + " rev</span><span>" + ago(x.createdAt) + '</span><span class="mono">' + esc(tail(x.path)) + "</span></div></div>"; }).join("") : '<div class="empty">No documents. <code>opengate doc add &lt;file.md&gt;</code> stores one; adding it again after an edit stores a revision.</div>';
  });
}
function openDoc(id, rev) {
  api("/doc", { id: id, rev: rev }).then(function (d) {
    if (d.error) { $("#ddoc").innerHTML = '<div class="empty">' + esc(d.error) + "</div>"; return; }
    var revs = d.revisions.map(function (r) { return '<option value="' + r.rev + '"' + (r.rev === d.revision.rev ? " selected" : "") + ">rev " + r.rev + " · " + esc(dayhm(r.createdAt || r.ts || "")) + "</option>"; }).join("");
    $("#ddoc").innerHTML = '<div class="bar pad" style="margin:0"><h2 style="font-size:15px">' + esc(d.doc.title || tail(d.doc.path)) + '</h2><span class="grow" style="flex:1"></span><select id="drev" style="width:auto">' + revs + '</select><select id="dcmp" style="width:auto"><option value="">diff against…</option>' + revs + "</select></div>"
      + '<div class="pad" id="dbody">' + d.paragraphs.map(function (p, i) { return '<div style="display:grid;grid-template-columns:34px 1fr;gap:8px;margin-bottom:8px"><span class="num faint" style="text-align:right">' + (i + 1) + '</span><div style="white-space:pre-wrap;overflow-wrap:anywhere">' + esc(p) + "</div></div>"; }).join("") + "</div>";
    $("#drev").addEventListener("change", function (e) { openDoc(id, e.target.value); });
    $("#dcmp").addEventListener("change", function (e) {
      if (!e.target.value) return;
      api("/doc-diff", { id: id, a: e.target.value, b: d.revision.rev }).then(function (x) {
        var ops = x.ops || [];
        $("#dbody").innerHTML = '<pre class="diff">' + ops.map(function (o) { return esc((o.kind === "add" ? "+ " : o.kind === "del" || o.kind === "remove" ? "- " : "  ") + o.line); }).join("\n") + "</pre>";
      });
    });
  });
}
document.addEventListener("click", function (e) { var x = e.target.closest("[data-doc]"); if (x) { $$("[data-doc]").forEach(function (y) { y.setAttribute("aria-selected", String(y === x)); }); openDoc(Number(x.dataset.doc)); } });

/* ---------------- connectors ---------------- */
function viewConnectors() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Connectors</h2><span class="sub">MCP servers — gated through the proxy, or reaching tools directly</span></div><section class="sheet" id="cl"><div class="skel"></div></section>';
  api("/connectors").then(function (d) {
    $("#cl").innerHTML = '<table><tr><th>connector</th><th>status</th><th class="n">calls</th><th class="n">denied</th><th>last used</th></tr>' + d.connectors.map(function (c) {
      var st = c.status === "proxied" ? '<span class="ok">gated</span>' : c.status === "direct" ? '<span class="sig">direct — not gated</span>' : '<span class="faint">' + esc(c.status) + "</span>";
      return "<tr><td><b>" + esc(c.name) + '</b><div class="faint" style="font-size:11px">' + esc(c.description) + '</div></td><td>' + st + '</td><td class="n">' + n(c.calls) + '</td><td class="n' + (c.denies ? " sig" : "") + '">' + (c.denies || "") + '</td><td class="dim">' + (c.lastUsed ? ago(c.lastUsed) : "—") + "</td></tr>";
    }).join("") + '</table><div class="note pad" style="margin:0">Put one behind the gate: <code>opengate connect add &lt;name&gt;</code> · every call then passes the policy and leaves a receipt. <code>opengate connect status</code> reads the real harness config.</div>';
  });
}

/* ---------------- team ---------------- */
function viewTeam() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Team</h2><span class="sub">no server: signed bundles in a folder the team already shares</span></div><section class="sheet pad" id="tm"><div class="skel"></div></section>';
  api("/team").then(function (d) {
    $("#tm").innerHTML = (d.me ? line("you", esc(d.me.name) + ' <span class="faint mono">' + esc(d.me.fingerprint || "") + "</span>") : '<div class="note">Not set up. <code>opengate team init --name &lt;you&gt;</code> creates your signing key; share <code>opengate team whoami</code> with teammates.</div>')
      + line("teammates", n(d.members.length)) + line("revoked", n(d.revoked)) + line("last push", d.lastPush ? ago(d.lastPush.ts || d.lastPush) : "—") + line("last pull", d.lastPull ? ago(d.lastPull.ts || d.lastPull) : "—")
      + (d.members.length ? '<table style="margin-top:10px"><tr><th>name</th><th>roles</th><th>key</th></tr>' + d.members.map(function (m) { return "<tr><td><b>" + esc(m.name) + "</b></td><td>" + esc((m.roles || []).join(", ")) + '</td><td class="mono faint">' + esc(m.fingerprint || "") + "</td></tr>"; }).join("") + "</table>" : "")
      + '<div class="note">A bundle from someone not on your roster, revoked, or without the role is refused and counted. Roles: <code>opengate team roles</code>.</div>';
  });
  // Team hub (ADR-028): the decrypted view the last opengate team hub sync cached on this device. The panel never contacts the hub.
  var hubBox = document.createElement("section");
  hubBox.className = "sheet pad";
  hubBox.style.marginTop = "12px";
  v.appendChild(hubBox);
  // Several hubs (one per client): every named hub the operator belongs to, its asks labelled with the hub name.
  function namedHubs(d) {
    (d && d.hubs ? d.hubs : []).forEach(function (h) {
      var w = h.view;
      if (!w || !w.team) { hubBox.insertAdjacentHTML('beforeend', '<h3 style="margin-top:14px">Team hub · ' + esc(h.name) + '</h3><div class="note">Not synced yet: <code>opengate team hub sync --hub-name ' + esc(h.name) + '</code></div>'); return; }
      var rows = (w.pending || []).map(function (a) { return '<tr><td>' + esc(a.requester) + '</td><td>' + esc(a.toolName) + '</td><td>' + esc(a.summary) + '</td><td>' + n(a.have) + '/' + n(a.needed) + '</td><td>' + (a.canAnswer ? '<button class="btn ghost" data-team-ans="deny" data-hub="' + esc(h.name) + '" data-rid="' + esc(a.requestId) + '">Deny</button> <button class="btn sigbtn" data-team-ans="approve" data-hub="' + esc(h.name) + '" data-rid="' + esc(a.requestId) + '">Approve</button>' : '<span class="faint mono">' + (a.mine ? 'yours' : a.answered ? 'answered' : 'not an approver') + '</span>') + '</td></tr>'; }).join('');
      hubBox.insertAdjacentHTML('beforeend', '<h3 style="margin-top:14px">Team hub · ' + esc(h.name) + '</h3>' + line('you', esc(w.me.name) + ' · ' + esc(w.me.role)) + line('policy', 'v' + n(w.policy.version))
        + (rows ? '<table><tr><th>from</th><th>tool</th><th>what</th><th>have/need</th><th>answer</th></tr>' + rows + '</table>' : '<div class="note">No team approvals pending in this hub.</div>'));
    });
  }
  api("/team-hub").then(function (d) {
    if (!d || !d.team) { hubBox.innerHTML = '<div class="note">Team hub: not joined. <code>opengate team hub create</code> or <code>join &lt;invite&gt;</code> (end-to-end encrypted, any folder/ssh/git/S3 hub).</div>'; namedHubs(d); return; }
    var ap = d.approvals || {}, lat = ap.latency || {};
    hubBox.innerHTML = "<h3>Team hub</h3>" + line("you", esc(d.me.name) + " · " + esc(d.me.role)) + line("key epoch", n(d.team.epoch)) + line("policy", "v" + n(d.policy.version) + (d.policy.appliedBy.length ? " · applied by " + esc(d.policy.appliedBy.join(", ")) : ""))
      + line("approvals", n(ap.total) + " asked · " + n(ap.approved) + " approved · " + n(ap.denied) + " denied" + (lat.n ? " · p50 " + Math.round(lat.p50Ms / 1000) + "s" : "")) + line("team events (7d)", n(d.totals.events7d))
      + '<table style="margin-top:10px"><tr><th>member</th><th>device</th><th>role</th><th>last seen</th><th>policy</th><th>events 7d</th></tr>' + d.members.map(function (m) { return "<tr><td><b>" + esc(m.name) + "</b></td><td>" + esc(m.device) + "</td><td>" + esc(m.role) + "</td><td>" + (m.lastSeen ? ago(m.lastSeen) : "—") + "</td><td>v" + n(m.policyVersion) + "</td><td>" + (m.events7d === null ? "—" : n(m.events7d)) + "</td></tr>"; }).join("") + "</table>"
      + (d.pending.length ? '<h3 style="margin-top:12px">Team approvals</h3><table><tr><th>from</th><th>tool</th><th>what</th><th>have/need</th><th>answer</th></tr>' + d.pending.map(function (a) { return "<tr><td>" + esc(a.requester) + "</td><td>" + esc(a.toolName) + "</td><td>" + esc(a.summary) + "</td><td>" + n(a.have) + "/" + n(a.needed) + '</td><td>' + (a.canAnswer ? '<button class="btn ghost" data-team-ans="deny" data-rid="' + esc(a.requestId) + '">Deny</button> <button class="btn sigbtn" data-team-ans="approve" data-rid="' + esc(a.requestId) + '">Approve</button>' : '<span class="faint mono">' + (a.mine ? "yours" : a.answered ? "answered" : "not an approver") + "</span>") + "</td></tr>"; }).join("") + "</table>" : '<div class="note">No team approvals pending.</div>')
      + (d.revoked.length ? '<div class="note">Revoked: ' + esc(d.revoked.map(function (r) { return r.name; }).join(", ")) + "</div>" : "")
      + (Object.keys(d.refused).length ? '<div class="note">Refused records: ' + esc(JSON.stringify(d.refused)) + "</div>" : "")
      + '<div class="note">Everything here was decrypted on this device from records the hub holds only as ciphertext. Refresh with <code>opengate team hub sync</code>; answers leave this device on the next <code>team hub sync</code> / <code>watch</code>.</div>'; namedHubs(d);
  });
  hubBox.addEventListener("click", function (e) {
    var b = e.target.closest("[data-team-ans]"); if (!b) return;
    $$("button", hubBox).forEach(function (x) { x.disabled = true; });
    act({ op: "team.decide", requestId: b.dataset.rid, ...(b.dataset.hub ? { hub: b.dataset.hub } : {}), decision: b.dataset.teamAns }).then(function (r) { toast(r.message, !r.ok); viewTeam(); pollApprovals(); });
  });
}

/* ---------------- secrets / datasets ---------------- */
function viewSecrets() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Secrets</h2><span class="sub">names only — values live in your OS keychain and never reach this page</span></div><section class="sheet pad" id="sc"><div class="skel"></div></section>';
  api("/secrets").then(function (d) {
    $("#sc").innerHTML = line("keychain", esc(d.backend)) + line("secrets stored", n(d.names.length)) + (d.names.length ? '<div class="steps" style="margin-top:10px">' + d.names.map(function (x) { return '<span class="step">' + esc(x) + "</span>"; }).join("") + "</div>" : "")
      + '<div class="note">Store one: <code>opengate secret set NAME</code> (reads the value from stdin). Point a policy key at it with <code>vault:NAME</code>.</div>';
  });
}
function viewDatasets() {
  var v = $("#view");
  v.innerHTML = '<div class="bar"><h2>Datasets</h2><span class="sub">receipted, redacted JSONL for training elsewhere — nothing is trained here</span></div><section class="sheet pad" id="ds"><div class="skel"></div></section>';
  api("/datasets").then(function (d) {
    var k = d.kinds;
    $("#ds").innerHTML = line("sft — prompt → what the agent did", n(k.sft)) + line("pref — your corrections as preference pairs", n(k.pref)) + line("gate — command → gate decision", n(k.gate)) + line("facts — fact → its source events", n(k.facts))
      + '<div class="note">' + esc(d.note || "") + ' Export: <code>opengate dataset export --kind sft --safe --out sft.jsonl</code> — every row carries its source event ids; a row with a credential is dropped, never exported.</div>';
  });
}

var VIEWS = { readout: viewReadout, live: viewLive, runs: viewRuns, forge: viewForge, docs: viewDocs, connectors: viewConnectors, team: viewTeam, secrets: viewSecrets, datasets: viewDatasets, brain: viewBrain, gate: viewGate, sessions: viewSessions, work: viewWork, spend: viewSpend, "history": viewHistory, approvals: viewApprovals, replay: viewReplay, status: viewStatus, "gatereport": viewGatereport, health: viewHealth };
function render() {
  var f = VIEWS[S.view] || viewReadout;
  if (!VIEWS[S.view]) S.view = "readout";
  $("#wires").innerHTML = "";
  try { f(); } catch (e) { $("#view").innerHTML = '<div class="empty">Could not draw this view: ' + esc(e.message) + "</div>"; }
  $("main").scrollTop = 0; window.scrollTo(0, 0);
}

/* ---------------- boot + live ---------------- */
function refreshSoft() {
  return api("/overview").then(function (o) {
    S.overview = o; hud(o); renderRail();
    if (S.view === "readout" && $("#readings")) $("#readings").innerHTML = readings(o);
    if (S.view === "spend") viewSpend();
  });
}
function health() {
  api("/health").then(function (d) {
    // T-18: a public tunnel opened in the last 24h is not a fact to scroll past.
    if (d.publicTunnel && d.publicTunnel.open && !$("#tunnel")) {
      $("#view").insertAdjacentHTML("beforebegin", '<div class="alert" id="tunnel">PUBLIC TUNNEL opened ' + esc(ago(d.publicTunnel.ts)) + " — opengate doctor · still needed?</div>");
    }
  });
}
function live() {
  if (!window.EventSource) return;
  var es = new EventSource("/api/stream?t=" + encodeURIComponent(T));
  es.onmessage = function (m) {
    var e; try { e = JSON.parse(m.data); } catch (x) { return; }
    setTail(e.ts, e.agent, e.summary);
    if (S.overview) { S.overview.chain.count++; var l = $("#lamp span"); if (l && S.overview.chain.ok) l.textContent = "chain intact · " + n(S.overview.chain.count) + " events"; }
    if (S.view === "readout" && !S.win && !(e.eventType === "GateDecision" && e.decision === "allow") && (!S.logAgent || S.logAgent === e.agent)) {
      var box = $("#log");
      if (box) { var row = { id: e.id, ts: e.ts, agent: e.agent, type: e.eventType, tool: e.tool, decision: e.decision, summary: e.summary, cwd: "" }; box.insertAdjacentHTML("afterbegin", logRow(row, true)); while (box.children.length > 60) box.lastElementChild.remove(); var em = box.querySelector(".empty"); if (em) em.remove(); }
    }
    // the pen: the newest bucket of the trace grows as events land
    if (S.trace && S.view === "readout" && e.agent !== "opengate" && e.agent !== "panel" && (e.eventType === "PostToolUse" || e.eventType === "UserPromptSubmit")) {
      var ln = null; S.trace.lanes.forEach(function (x) { if (x.agent === e.agent) ln = x; });
      if (!ln) S.trace.lanes.forEach(function (x) { if (x.agent === "other") ln = x; });
      if (ln) { ln.counts[ln.counts.length - 1]++; ln.total++; clearTimeout(live.h); live.h = setTimeout(function () { drawTrace(S.trace, false); }, 400); }
    }
  };
}
(function boot() {
  $$("#range button").forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.r === S.range)); });
  var h = location.hash.replace("#/", ""); if (VIEWS[h]) S.view = h;
  renderRail();
  refreshSoft().then(function () { if (S.view === "spend") viewSpend(); });
  render(); health(); live(); pollApprovals(); setInterval(pollApprovals, 2000); setInterval(tickClocks, 1000);
  setInterval(refreshSoft, 60000);
})();
</script>
</body>
</html>`;
}
