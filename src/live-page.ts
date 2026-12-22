/**
 * The live panel page — one self-contained HTML string: no framework, no CDN, no web font, no build step.
 * Every value from the server is put in with textContent / createElement, never innerHTML, so a hostile command
 * line in a summary cannot become markup. Written with String.raw: the script uses no backticks or ${}.
 */
export function livePage(): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>Golden Gate — live</title>
<style>
:root{--bg:#0f1412;--card:#161d1a;--line:#26322d;--ink:#e3ebe6;--dim:#93a39a;--ok:#5fc08c;--warn:#f0b24a;--bad:#ff6a5c;--acc:#ff8a4c;color-scheme:dark}
@media (prefers-color-scheme:light){:root{--bg:#eef1ec;--card:#fff;--line:#cfd8d1;--ink:#14201a;--dim:#55645b;--ok:#1f6b45;--warn:#9a6200;--bad:#b3261e;--acc:#c2410c;color-scheme:light}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;padding:env(safe-area-inset-top) 12px 40px}
header{display:flex;align-items:center;gap:10px;padding:12px 0;position:sticky;top:0;background:var(--bg);z-index:5;border-bottom:1px solid var(--line)}
h1{font-size:16px;margin:0;flex:1}h2{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);margin:22px 0 8px}
.dot{width:10px;height:10px;border-radius:50%;background:var(--bad)}.dot.on{background:var(--ok)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px;margin:8px 0}
.card.pend{border-color:var(--acc);box-shadow:0 0 0 1px var(--acc)}
.mono{font:12.5px/1.4 ui-monospace,"SF Mono",Menlo,Consolas,monospace;word-break:break-word;white-space:pre-wrap}
.dim{color:var(--dim);font-size:12.5px}
.row{display:flex;gap:8px;margin-top:10px}.row button{flex:1}
button{font:inherit;font-weight:600;padding:14px;border:0;border-radius:10px;color:#fff;cursor:pointer;min-height:48px}
button.y{background:#2e7d4f}button.n{background:#6b2a26}button:disabled{opacity:.45}
input.code{width:100%;font:inherit;padding:12px;margin-top:8px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
.tag{display:inline-block;padding:1px 7px;border-radius:99px;font-size:11.5px;font-weight:700;margin-right:6px;border:1px solid currentColor}
.allow{color:var(--ok)}.deny{color:var(--bad)}.ask{color:var(--warn)}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}.chip{border:1px solid var(--line);background:var(--card);color:var(--ink);padding:6px 12px;min-height:0;border-radius:99px;font-weight:500}.chip.on{border-color:var(--acc);color:var(--acc)}
.item{padding:7px 0;border-bottom:1px solid var(--line)}.item:last-child{border:0}
#stream{max-height:55vh;overflow:auto}
.bar{height:8px;border-radius:4px;background:var(--line);overflow:hidden;margin-top:4px}.bar>i{display:block;height:100%;background:var(--ok)}
#msg{position:fixed;left:12px;right:12px;bottom:12px;background:var(--card);border:1px solid var(--acc);border-radius:10px;padding:12px;display:none;z-index:9}
</style>
</head>
<body>
<header><span id="dot" class="dot"></span><h1>Golden Gate · live</h1><span id="clock" class="dim"></span></header>
<h2>Waiting for you <span id="pc" class="dim"></span></h2>
<div id="pending"><div class="dim">Nothing is waiting.</div></div>
<h2>Gated calls (live)</h2>
<div class="chips" id="chips"></div>
<div class="card" id="stream"><div class="dim">Connecting…</div></div>
<h2>Recent denials &amp; asks</h2><div class="card" id="recent"></div>
<h2>Gate coverage · 7 days</h2><div class="card" id="cov"><div class="dim">Computing…</div></div>
<h2>Restore points</h2><div class="card" id="cps"></div>
<div id="msg"></div>
<script>
(function(){
var TOKEN=new URLSearchParams(location.search).get("t")||"";
var $=function(id){return document.getElementById(id)};
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e}
function hhmm(ts){return String(ts||"").slice(11,19)}
var shown=0,filter="all",MAXROWS=300;
function flash(t){var m=$("msg");m.textContent=t;m.style.display="block";clearTimeout(flash.t);flash.t=setTimeout(function(){m.style.display="none"},5000)}

// ---- pending approvals ----
var codes={};
function renderPending(list,factor,now){
  var box=$("pending");box.textContent="";$("pc").textContent=list.length?"("+list.length+")":"";
  if(!list.length){box.appendChild(el("div","dim","Nothing is waiting."));return}
  list.forEach(function(p){
    var c=el("div","card pend");
    c.appendChild(el("div","dim",p.harness+" · "+p.toolName+" · via "+p.via+" · id "+p.id8+" · "+Math.max(0,Math.round((p.expiresAt-now)/1000))+"s left"));
    c.appendChild(el("div","mono",p.summary));
    c.appendChild(el("div","dim",p.reason+(p.risk?" · judge "+p.risk:"")));
    if(p.team){c.appendChild(el("div","dim","Team ask — answer in Telegram or: opengate approve "+p.id8));box.appendChild(c);return}
    var inp=null;
    if(factor!=="none"){inp=el("input","code");inp.setAttribute("inputmode","numeric");inp.setAttribute("autocomplete","one-time-code");inp.setAttribute("maxlength","6");inp.placeholder=factor==="totp"?"6-digit authenticator code (to approve)":"6-digit pairing code from Telegram (to approve)";inp.value=codes[p.nonce]||"";inp.oninput=function(){codes[p.nonce]=inp.value};c.appendChild(inp)}
    var row=el("div","row"),y=el("button","y","Approve once"),n=el("button","n","Deny");
    function go(data){y.disabled=n.disabled=true;
      fetch("/api/decide",{method:"POST",headers:{"content-type":"application/json","x-opengate-token":TOKEN},body:JSON.stringify({data:data,code:inp?inp.value:undefined})})
       .then(function(r){return r.json()}).then(function(j){flash(j.message);snap()}).catch(function(e){flash("Request failed: "+e);y.disabled=n.disabled=false})}
    y.onclick=function(){go(p.approve)};n.onclick=function(){go(p.deny)};
    if(factor==="none"){y.disabled=true;y.textContent="Approve (off here)";c.appendChild(el("div","dim","Approve is off in the panel: no TOTP and no Telegram pairing code. Use Telegram or: opengate approve "+p.id8))}
    row.appendChild(y);
    if(p.approveFor&&factor!=="none"){Object.keys(p.approveFor).forEach(function(sp){var b=el("button","y","Approve "+(sp==="1d"?"1 day":"7 days"));b.onclick=function(){go(p.approveFor[sp])};row.appendChild(b)})}
    row.appendChild(n);c.appendChild(row);box.appendChild(c)});
}

// ---- stream ----
function tagFor(d){return el("span","tag "+(d||""),d||"")}
function line(it,withReason){
  var d=el("div","item");
  var top=el("div","");
  if(it.type==="GateDecision")top.appendChild(tagFor(it.decision));
  else top.appendChild(el("span","tag",it.type.replace("Approval","").replace("CheckpointRestored","restore")));
  if(it.decision&&it.type==="ApprovalDecision")top.appendChild(tagFor(it.decision==="approve"?"allow":"deny"));
  top.appendChild(el("span","dim",hhmm(it.ts)+" · "+it.agent+" · "+(it.tool||"")+(it.via?" · via "+it.via+(it.chat?"/"+it.chat:""):"")));
  d.appendChild(top);
  if(it.summary)d.appendChild(el("div","mono",it.summary));
  if(withReason&&it.reason)d.appendChild(el("div","dim",it.reason+(it.rule?" · rule "+it.rule:"")));
  d.setAttribute("data-k",it.type==="GateDecision"?it.decision:"other");
  return d}
function apply(){var s=$("stream");for(var i=0;i<s.children.length;i++){var k=s.children[i].getAttribute("data-k");s.children[i].style.display=(filter==="all"||k===filter||(filter==="other"&&k==="other"))?"":"none"}}
function addItem(it,first){
  var s=$("stream");if(!shown&&s.firstChild&&!s.firstChild.getAttribute("data-k"))s.textContent="";
  var nearTop=s.scrollTop<40;s.insertBefore(line(it,true),s.firstChild);shown++;
  while(s.children.length>MAXROWS)s.removeChild(s.lastChild);
  if(!first&&(it.type==="ApprovalRequested"||it.type==="ApprovalDecision"))snap();
  apply();if(nearTop)s.scrollTop=0}
["all","ask","deny","allow","other"].forEach(function(f){var b=el("button","chip"+(f==="all"?" on":""),f);b.onclick=function(){filter=f;[].forEach.call($("chips").children,function(c){c.className="chip"+(c.textContent===f?" on":"")});apply()};$("chips").appendChild(b)});
var es=null,backoff=0;
function connect(){
  es=new EventSource("/api/stream?t="+encodeURIComponent(TOKEN));
  es.onopen=function(){$("dot").className="dot on";backoff=0};
  es.onmessage=function(m){try{addItem(JSON.parse(m.data),false)}catch(e){}};
  es.onerror=function(){$("dot").className="dot"};
}
fetch("/api/recent?n=40&t="+encodeURIComponent(TOKEN)).then(function(r){return r.json()}).then(function(j){
  $("stream").textContent="";j.items.forEach(function(it){addItem(it,true)});if(!j.items.length)$("stream").appendChild(el("div","dim","No gated calls yet."));connect()}).catch(function(){connect()});

// ---- snapshot ----
function snap(){
  fetch("/api/snapshot?t="+encodeURIComponent(TOKEN)).then(function(r){if(r.status===403){flash("Bad token — use the URL the command printed.");throw 0}return r.json()}).then(function(s){
    renderPending(s.pending,s.factor||(s.totp?"totp":"none"),s.now);
    var r=$("recent");r.textContent="";if(!s.recent.length)r.appendChild(el("div","dim","No denials or asks in the last 2000 gated calls."));s.recent.forEach(function(it){r.appendChild(line(it,true))});
    var k=$("cps");k.textContent="";if(!s.checkpoints.length)k.appendChild(el("div","dim","None yet. The gate snapshots a git repo before a destructive shell command."));
    s.checkpoints.forEach(function(p){var d=el("div","item");d.appendChild(el("div","mono",p.id+"  before "+p.kind+(p.copied?"  (+"+p.copied+" copied)":"")));d.appendChild(el("div","dim",p.ts.slice(0,16).replace("T"," ")+" · "+p.root));d.appendChild(el("div","dim",p.summary));d.appendChild(el("div","dim","restore: opengate checkpoint restore "+p.id+" --yes"));k.appendChild(d)});
  }).catch(function(){});
}
function cov(){
  fetch("/api/coverage?t="+encodeURIComponent(TOKEN)).then(function(r){return r.json()}).then(function(s){
    var c=$("cov");c.textContent="";if(!s.coverage.length)c.appendChild(el("div","dim","No gated tool calls in 7 days."));
    s.coverage.forEach(function(a){var d=el("div","item");d.appendChild(el("div","",a.agent+" — "+(a.pct*100).toFixed(1)+"% of "+a.total+" calls had a gate decision"));var b=el("div","bar"),i=el("i");i.style.width=(a.pct*100)+"%";if(a.pct<0.99)i.style.background="var(--warn)";b.appendChild(i);d.appendChild(b);c.appendChild(d)});
  }).catch(function(){});
}
snap();setInterval(snap,3000);cov();setInterval(cov,300000);
setInterval(function(){$("clock").textContent=new Date().toLocaleTimeString()},1000);
})();
</script>
</body>
</html>`;
}
