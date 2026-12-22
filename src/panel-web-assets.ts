/**
 * The web panel's static assets, served from the panel itself (`script-src 'self'`, `style-src 'self'`): no inline
 * script, no inline style, no event-handler attributes, no third-party origin. The client builds DOM nodes with
 * textContent only — a ledger string can never become markup, whatever it contains.
 *
 * Written without backticks and `${` on purpose: this file is a TS template literal.
 */
export const PANEL_CSS = `
:root{color-scheme:dark;--bg:#0e1116;--card:#161b22;--line:#262d38;--fg:#e6e9ee;--dim:#8b95a5;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--acc:#58a6ff;--gold:#e3b341}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;gap:18px;padding:10px 18px;border-bottom:1px solid var(--line);background:#0b0e13;position:sticky;top:0;z-index:2;flex-wrap:wrap}
header .brand{font-weight:700;color:var(--gold);letter-spacing:.02em}
nav{display:flex;gap:4px;flex-wrap:wrap}
nav a{padding:5px 11px;border-radius:6px;color:var(--dim)}
nav a.on{background:var(--card);color:var(--fg);border:1px solid var(--line)}
.mode{margin-left:auto;font-size:12px;padding:3px 9px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}
.mode.share{color:var(--warn);border-color:var(--warn)}
main{padding:18px;max-width:1280px;margin:0 auto}
h1{font-size:18px;margin:0 0 14px}h2{font-size:14px;margin:22px 0 8px;color:var(--dim);text-transform:uppercase;letter-spacing:.06em}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(210px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:13px 15px}
.card .k{color:var(--dim);font-size:12px;text-transform:uppercase;letter-spacing:.05em}
.card .v{font-size:26px;font-weight:650;margin-top:4px}
.card .s{color:var(--dim);font-size:12px;margin-top:2px}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.dim{color:var(--dim)}
progress{width:100%;height:8px;accent-color:var(--ok);margin-top:8px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--dim);font-weight:500;font-size:12px}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
.banner{padding:10px 14px;border-radius:8px;margin-bottom:14px;border:1px solid var(--line);background:var(--card)}
.banner.bad{border-color:var(--bad)}.banner.warn{border-color:var(--warn)}
.pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;border:1px solid var(--line);color:var(--dim)}
.pill.allow,.pill.done,.pill.approve,.pill.ready{color:var(--ok);border-color:var(--ok)}
.pill.ask,.pill.running,.pill.pending,.pill.accepted,.pill.awaiting-approval{color:var(--warn);border-color:var(--warn)}
.pill.deny,.pill.failed,.pill.declined,.pill.denied,.pill.abandoned,.pill.interrupted{color:var(--bad);border-color:var(--bad)}
.lanes{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));align-items:start}
.lane{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.lane>h3{margin:0;padding:8px 12px;font-size:13px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between}
.lane .items{max-height:420px;overflow:auto}
.ev{padding:5px 12px;border-bottom:1px solid #1d232d;font-size:12.5px;display:grid;grid-template-columns:auto 1fr;gap:2px 9px}
.ev .t{color:var(--dim)}.ev .m{word-break:break-word}.ev.fresh{background:#1b2230}
.ev.deny{border-left:3px solid var(--bad)}.ev.ask{border-left:3px solid var(--warn)}.ev.allow{border-left:3px solid #1f6f33}
.q{background:var(--card);border:1px solid var(--warn);border-radius:10px;padding:12px 15px;margin-bottom:10px}
.q pre{white-space:pre-wrap;word-break:break-word;background:#0b0e13;padding:8px 10px;border-radius:6px;margin:8px 0}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
button,input[type=text],input[type=search],input[type=password]{font:inherit;color:var(--fg);background:#0b0e13;border:1px solid var(--line);border-radius:6px;padding:6px 10px}
button{cursor:pointer}button:hover{border-color:var(--acc)}
.tabs{display:flex;gap:6px;margin:10px 0}.tabs button.on{border-color:var(--acc);color:var(--acc)}
.empty{color:var(--dim);padding:14px 0}
.fleet .card{margin:8px 10px}
.receipts a{margin-right:6px}
footer{color:var(--dim);font-size:12px;text-align:center;padding:22px}
form.login{max-width:340px;margin:12vh auto;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:22px}
form.login input{width:100%;margin:10px 0}form.login button{width:100%}
`;

export const PANEL_JS = `
"use strict";
(function () {
  var page = document.body.getAttribute("data-page");
  var app = document.getElementById("app");
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = String(text); return n; }
  function add(parent) { for (var i = 1; i < arguments.length; i++) { if (arguments[i]) parent.appendChild(arguments[i]); } return parent; }
  function api(path) { return fetch(path, { credentials: "same-origin", headers: { accept: "application/json" } }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }); }
  function hm(ts) { return ts ? String(ts).slice(11, 19) : ""; }
  function dur(ms) { if (ms === null || ms === undefined) return "-"; var s = Math.round(ms / 1000); if (s < 60) return s + "s"; var m = Math.floor(s / 60); if (m < 60) return m + "m " + (s % 60) + "s"; return Math.floor(m / 60) + "h " + (m % 60) + "m"; }
  function pill(text) { return el("span", "pill " + String(text).replace(/[^a-z-]/g, ""), text); }
  function card(k, v, s, cls) { var c = el("div", "card"); add(c, el("div", "k", k), el("div", "v " + (cls || ""), v), s ? el("div", "s", s) : null); return c; }
  function table(head, rows) {
    var t = el("table"); var tr = el("tr");
    head.forEach(function (h) { tr.appendChild(el("th", "", h)); });
    add(t, add(el("thead"), tr)); var tb = el("tbody");
    rows.forEach(function (r) { var x = el("tr"); r.forEach(function (c) { var td = el("td"); if (c && c.nodeType) td.appendChild(c); else td.textContent = c === null || c === undefined ? "" : String(c); x.appendChild(td); }); tb.appendChild(x); });
    t.appendChild(tb); return t;
  }
  function receipts(ids) { var s = el("span", "receipts mono dim"); (ids || []).slice(0, 8).forEach(function (i) { s.appendChild(el("span", "", "#" + i + " ")); }); return s; }
  function fail(e) { app.textContent = ""; add(app, el("div", "banner bad", "Could not load: " + e.message)); }

  var views = {};

  views.overview = function () {
    function chainParts(c) {
      if (c.state === "checking") return ["checking…", "walking every event in the background; a large ledger takes a while. The rest of this page does not wait for it.", "warn"];
      if (c.state === "error") return ["unknown", "could not verify here (" + c.error + "). Run: opengate ledger verify", "warn"];
      var when = c.count + " events checked " + hm(c.checkedAt) + (c.checking ? " · re-checking…" : "");
      if (c.state === "ok") return ["intact", when, "ok"];
      if (c.state === "unverifiable") return ["unverified", c.unverifiable + " sealed event(s) cannot be read without the key. " + when, "warn"];
      return ["BROKEN", "breaks at event #" + c.brokenAtId + ". " + when, "bad"];
    }
    api("/api/overview").then(function (d) {
      app.textContent = "";
      add(app, el("h1", "", "Overview"));
      if (d.halt) add(app, el("div", "banner bad", d.halt));
      var chainBanner = el("div");
      add(app, chainBanner);
      var g = el("div", "grid");
      var chainHolder = el("div");
      function paintChain(c) {
        var p = chainParts(c);
        chainHolder.textContent = ""; chainHolder.appendChild(card("Hash chain", p[0], p[1], p[2]));
        chainBanner.textContent = "";
        if (c.state === "broken") chainBanner.appendChild(el("div", "banner bad", "Hash chain broken at event #" + c.brokenAtId + ". Run: opengate ledger verify"));
      }
      paintChain(d.chain);
      add(g, chainHolder);
      var covHolder = el("div"); covHolder.appendChild(card("Gate coverage 7d", "…", "reading the week's tool calls"));
      add(g, covHolder);
      add(g, card("Pending approvals", d.pending, d.pending ? "needs you" : "nothing waiting", d.pending ? "warn" : "ok"));
      add(g, card("Gate 7d", d.gate7d.allow + " / " + d.gate7d.ask + " / " + d.gate7d.deny, "allow / ask / deny"));
      var fleetHolder = el("div"); fleetHolder.appendChild(card("Fleet running", "…", "delegated steps"));
      add(g, fleetHolder);
      add(g, card("Ledger", d.events, "events recorded"));
      add(g, card("Approver 2nd factor", d.totp ? "TOTP" : "none", d.totp ? "approve in a panel needs a code" : "set up: opengate approve-web totp setup", d.totp ? "ok" : "warn"));
      var covBox = el("div");
      add(app, g, el("h2", "", "Coverage by agent (7 days)"), covBox);
      covBox.appendChild(el("div", "empty", "Loading…"));
      // first paint is done: the chain walk and the week's coverage fill in as they finish
      if (d.chain.state === "checking" || d.chain.checking) {
        var polls = 0;
        var t = setInterval(function () {
          polls++;
          api("/api/chain").then(function (c) { paintChain(c); if ((c.state !== "checking" && !c.checking) || polls > 150) clearInterval(t); }).catch(function () { clearInterval(t); });
        }, 2000);
      }
      var glance = el("div"); add(app, glance);
      api("/api/overview/glance").then(function (x) {
        glance.textContent = "";
        add(glance, el("h2", "", "Recent denials and asks"));
        if (!x.decisions.length) add(glance, el("div", "empty", "None in the newest gate decisions."));
        else add(glance, table(["when", "agent", "decision", "tool", "why"], x.decisions.map(function (r) { return [hm(r.ts), r.agent, pill(r.decision || ""), r.tool || "", r.reason || r.summary || ""]; })));
        add(glance, el("h2", "", "Open todos (" + x.todos.length + ")"));
        if (!x.todos.length) add(glance, el("div", "empty", "No open todos."));
        else add(glance, table(["#", "added", "todo"], x.todos.map(function (t) { return [t.id, String(t.createdAt).slice(0, 10), t.content + (t.stale ? "  (stale)" : "")]; })));
        add(glance, el("h2", "", "Open handoffs (" + x.handoffs.length + ")"));
        if (!x.handoffs.length) add(glance, el("div", "empty", "No handoff is waiting."));
        else add(glance, table(["#", "from", "to", "status", "task"], x.handoffs.map(function (h) { return [h.id, h.from, h.to, pill(h.status), h.task]; })));
      }).catch(function () { /* the cards above stand on their own */ });
      api("/api/overview/late").then(function (l) {
        var cov = l.coverage;
        covHolder.textContent = ""; var cc = card("Gate coverage 7d", Math.round(cov.pct * 100) + "%", cov.covered + " of " + cov.total + " tool calls", cov.pct >= 0.95 ? "ok" : "warn");
        var prog = el("progress"); prog.max = 100; prog.value = Math.round(cov.pct * 100); cc.appendChild(prog); covHolder.appendChild(cc);
        fleetHolder.textContent = ""; fleetHolder.appendChild(card("Fleet running", l.fleet.running, "delegated steps"));
        covBox.textContent = "";
        if (!cov.byAgent.length) covBox.appendChild(el("div", "empty", "No tool calls in the window."));
        else covBox.appendChild(table(["agent", "calls", "through the gate", "coverage"], cov.byAgent.map(function (a) { return [a.agent, a.total, a.covered, Math.round(a.pct * 100) + "%"]; })));
      }).catch(function () { covBox.textContent = ""; covBox.appendChild(el("div", "empty", "Coverage could not be read.")); });
    }).catch(fail);
  };

  views.war = function () {
    app.textContent = "";
    var bar = el("div", "row"); var pause = el("button", "", "Pause"); var status = el("span", "dim", "connecting…");
    add(bar, el("h1", "", "War Room"), pause, status);
    var pend = el("div"); var note = el("div"); var lanes = el("div", "lanes"); var olderBox = el("div");
    add(app, bar, pend, note, lanes, olderBox);
    var paused = false; var seen = {}; var laneEls = {};
    pause.addEventListener("click", function () { paused = !paused; pause.textContent = paused ? "Resume" : "Pause"; });
    function laneFor(name) {
      if (laneEls[name]) return laneEls[name];
      var l = el("div", "lane"); var h = el("h3"); add(h, el("span", "", name), el("span", "dim", "")); var items = el("div", "items");
      add(l, h, items); lanes.appendChild(l); laneEls[name] = { box: l, items: items, count: h.lastChild, n: 0 }; return laneEls[name];
    }
    function put(it, fresh, older) {
      if (seen[it.id]) return; seen[it.id] = true;
      var lane = laneFor(it.agent === "opengate" ? "gate" : it.agent);
      var d = it.decision || ""; var row = el("div", "ev " + d + (fresh ? " fresh" : ""));
      add(row, el("span", "t mono", hm(it.ts)));
      var TAGS = { PostToolUse: "tool", PostToolUseFailure: "failed", SessionStart: "session", ApprovalRequested: "asked", ApprovalDecision: "answered", ApprovalChannelFailed: "channel failed", ApprovalCallbackRefused: "refused", Handoff: "handoff", HandoffAck: "handoff ack", HandoffDenied: "handoff denied", WorkflowStepStarted: "step start", WorkflowStepRan: "step end", WorkflowStepAbandoned: "step dropped", WorkflowStepInterrupted: "step cut", CheckpointRestored: "restore" };
      var m = el("div", "m"); var tag = it.type === "GateDecision" ? (d || "gate") : it.type === "ApprovalDecision" ? ((it.decision || "answered") + " via " + (it.via || "?")) : (TAGS[it.type] || it.type);
      add(m, pill(it.failed ? "failed" : tag), el("span", "", " " + (it.tool || "") + " "), el("span", "dim", it.summary || it.reason || ""));
      if (it.reason && it.summary) add(m, el("div", "dim", it.reason));
      row.appendChild(m);
      lane.n++;
      if (older) { lane.items.insertBefore(row, lane.items.firstChild); while (lane.items.children.length > 400) lane.items.removeChild(lane.items.lastChild); }
      else { lane.items.appendChild(row); while (lane.items.children.length > 60) lane.items.removeChild(lane.items.firstChild); lane.items.scrollTop = lane.items.scrollHeight; }
      lane.count.textContent = lane.n + " events";
    }
    function pending() {
      api("/api/approvals").then(function (a) {
        pend.textContent = "";
        a.pending.forEach(function (q) {
          var c = el("div", "q"); add(c, el("div", "", "Waiting: " + q.tool + " (" + q.harness + ") " + q.expiresInSec + "s left, id " + q.id8), el("pre", "mono", q.summary), el("div", "dim", "Answer in: " + q.answer.map(function (x) { return x.channel; }).join(", ") + " — see Approvals"));
          pend.appendChild(c);
        });
      }).catch(function () {});
    }
    function olderButton(before) {
      olderBox.textContent = "";
      if (!before) return;
      var b = el("button", "", "Load older events");
      b.addEventListener("click", function () {
        b.disabled = true;
        api("/api/war?before=" + encodeURIComponent(before)).then(function (o) {
          o.items.forEach(function (it) { put(it, false, true); });
          if (o.done) { olderBox.textContent = ""; olderBox.appendChild(el("div", "dim", "That is the start of the recorded history.")); }
          else olderButton(o.nextBefore);
        }).catch(function () { b.disabled = false; });
      });
      olderBox.appendChild(b);
    }
    api("/api/war").then(function (s) {
      if (s.empty) {
        note.appendChild(el("div", "empty", "No agent activity recorded yet. This page fills with what agents do through the gate, one lane per agent. To populate it: wire an agent with opengate init (check with opengate doctor), then work with it; delegated work shows up too (opengate handoff --to <agent> --task '...'). New events stream in live."));
      } else if (s.fallback) {
        note.appendChild(el("div", "banner", "Nothing in the last " + s.minutes + " minutes: showing the newest recorded events instead. New activity streams in live."));
      }
      s.lanes.forEach(function (l) { l.items.forEach(function (it) { put(it, false, false); }); });
      if (!s.empty) olderButton(s.nextBefore);
      var es = new EventSource("/api/stream" + (s.lastId ? "?last=" + s.lastId : ""));
      es.onopen = function () { status.textContent = "live"; status.className = "ok"; };
      es.onerror = function () { status.textContent = "reconnecting…"; status.className = "warn"; };
      es.onmessage = function (m) { if (paused) return; try { put(JSON.parse(m.data), true, false); } catch (e) { /* ignore a bad frame */ } };
      pending(); setInterval(pending, 4000);
    }).catch(fail);
  };

  views.approvals = function () {
    var meta = null; var msg = null;
    function post(path, body) {
      return fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-opengate-csrf": meta.csrf }, body: JSON.stringify(body) })
        .then(function (r) { return r.json().then(function (j) { j.status = r.status; return j; }); });
    }
    function say(t, bad) { if (msg) { msg.textContent = t; msg.className = bad ? "bad" : "ok"; } }
    function unlockBox(host) {
      var box = el("div", "q"); var inp = el("input"); inp.type = "password"; inp.placeholder = "approve token (from the terminal)"; inp.autocomplete = "off";
      var b = el("button", "", "Unlock approving");
      b.addEventListener("click", function () { post("/api/approve/unlock", { token: inp.value }).then(function (j) { inp.value = ""; if (j.ok) { meta.unlocked = true; draw(); } else say(j.message, true); }); });
      add(box, el("div", "dim", "Approving from the panel is ON for this run. The token is printed once in the terminal that started the server; using it opens a 10-minute approve session."), inp, b);
      host.appendChild(box);
    }
    function answer(q, decision, codeInp) {
      var body = { id: q.id8, decision: decision }; if (codeInp && codeInp.value) body.code = codeInp.value;
      post("/api/approve/decide", body).then(function (j) { say(j.message, !j.ok); draw(); });
    }
    function draw() {
      Promise.all([api("/api/approvals" + (meta && meta.unlocked ? "?watch=1" : "")), meta ? Promise.resolve(meta) : api("/api/meta")]).then(function (res) {
        var d = res[0]; meta = res[1];
        app.textContent = "";
        add(app, el("h1", "", "Approvals"));
        add(app, el("div", "banner", meta.approve ? "Approve is ON for this run (policy approvals.panel). Each answer is the same signed, receipted decision a Telegram button gives, and the gate only spends it for the identical call. Never answered by an agent." : "This page is read-only. Approvals are answered on a secure channel (terminal, Telegram, Slack/Discord, one-time link, live panel) — never from here, and never by an agent."));
        msg = el("div", "", ""); add(app, msg);
        if (meta.approve && !meta.unlocked) unlockBox(app);
        add(app, el("h2", "", "Waiting (" + d.pending.length + ")"));
        if (!d.pending.length) add(app, el("div", "empty", "Nothing is waiting."));
        d.pending.forEach(function (q) {
          var c = el("div", "q");
          add(c, el("div", "row", ""), el("pre", "mono", q.summary), el("div", "dim", q.reason));
          add(c.firstChild, pill(q.via), el("b", "", q.tool), el("span", "dim", q.harness + " · id " + q.id8 + " · " + q.expiresInSec + "s left"));
          if (meta.approve && meta.unlocked && !q.team) {
            var codeInp = null; var row = el("div", "row");
            if (meta.totp) { codeInp = el("input"); codeInp.placeholder = "TOTP code (to approve)"; codeInp.inputMode = "numeric"; codeInp.maxLength = 6; row.appendChild(codeInp); }
            var ok = el("button", "", "Approve once"); var no = el("button", "", "Deny");
            ok.addEventListener("click", function () { answer(q, "approve", codeInp); });
            no.addEventListener("click", function () { answer(q, "deny", codeInp); });
            add(row, ok, no); c.appendChild(row);
          }
          add(c, table(["answer in", "how"], q.answer.map(function (a) { return [a.channel, a.how]; })));
          app.appendChild(c);
        });
        add(app, el("h2", "", "Recently answered"));
        if (!d.decided.length) add(app, el("div", "empty", "None yet."));
        else add(app, table(["when", "id", "tool", "decision", "via", "waited", "command"], d.decided.map(function (x) { return [hm(x.decidedAt), x.id8, x.tool, pill(x.decision), x.via, x.waitedSec === null ? "" : x.waitedSec + "s", x.summary]; })));
        add(app, el("h2", "", "Sealed resume"));
        if (!d.resume.length) add(app, el("div", "empty", "No sealed calls. Enable with: opengate sealed enable"));
        else add(app, table(["id", "tool", "state", "use window", "command"], d.resume.map(function (x) { return [x.id8, x.tool, pill(x.state), x.useLeftSec === null ? "" : x.useLeftSec + "s", x.summary]; })));
      }).catch(fail);
    }
    draw(); setInterval(function () { if (!(document.activeElement && document.activeElement.tagName === "INPUT")) draw(); }, 5000);
  };

  views.memory = function () {
    app.textContent = "";
    var tab = "facts"; var q = "";
    var head = el("div", "row"); var search = el("input"); search.type = "search"; search.placeholder = "search facts…";
    var tabs = el("div", "tabs"); var body = el("div"); var detail = el("div");
    add(head, el("h1", "", "Memory"), search); add(app, head, tabs, body, detail);
    ["facts", "decisions", "notes", "todos", "goals"].forEach(function (t) { var b = el("button", "", t); b.addEventListener("click", function () { tab = t; load(); }); tabs.appendChild(b); });
    var timer = null; search.addEventListener("input", function () { clearTimeout(timer); timer = setTimeout(function () { q = search.value; load(); }, 250); });
    function show(id) {
      api("/api/fact?id=" + encodeURIComponent(id)).then(function (f) {
        detail.textContent = ""; add(detail, el("h2", "", "Receipts for fact #" + f.id), el("div", "card", f.content));
        add(detail, table(["event", "time", "agent", "type", "what"], f.receipts.map(function (r) { return ["#" + r.id, hm(r.ts), r.agent, r.type + (r.tool ? " " + r.tool : ""), r.summary]; })));
      }).catch(fail);
    }
    function load() {
      Array.prototype.forEach.call(tabs.children, function (b) { b.className = b.textContent === tab ? "on" : ""; });
      api("/api/memory?q=" + encodeURIComponent(q)).then(function (d) {
        body.textContent = "";
        if (tab === "facts") {
          add(body, el("div", "dim", d.facts.total + " facts"));
          add(body, table(["#", "kind", "fact", "scope", "conf", "receipts", ""], d.facts.facts.map(function (f) { var b = el("button", "", "why"); b.addEventListener("click", function () { show(f.id); }); return [f.id, f.kind + (f.golden ? " ★" : ""), f.content, f.scope || "", f.confidence, f.sources, b]; })));
        } else if (tab === "decisions") add(body, table(["#", "when", "decision"], d.decisions.map(function (x) { return [x.id, String(x.createdAt).slice(0, 10), x.content]; })));
        else if (tab === "notes") add(body, table(["#", "kind", "when", "note"], d.notes.map(function (x) { return [x.id, x.kind, String(x.createdAt).slice(0, 10), x.content]; })));
        else if (tab === "todos") add(body, table(["#", "added", "todo", "scope", "receipts"], d.todos.map(function (x) { return [x.id, String(x.createdAt).slice(0, 10), x.content + (x.stale ? "  (stale)" : ""), x.scope || "", receipts(x.receipts)]; })));
        else add(body, table(["#", "goal", "open", "done", "status", "receipts"], d.goals.map(function (g) { return [g.id, g.content, g.open, g.done, g.closedAt ? "closed" : g.stale ? "stale" : "active", receipts(g.receipts)]; })));
      }).catch(fail);
    }
    load();
  };

  var frictionTimer = null;
  views.friction = function () {
    if (frictionTimer) { clearTimeout(frictionTimer); frictionTimer = null; }
    api("/api/friction").then(function (d) {
      if (d.pending) {
        app.textContent = ""; add(app, el("h1", "", "Friction and coach"));
        add(app, el("div", "empty", d.error ? "Could not compute: " + d.error : "Computing from the ledger in the background (a large ledger takes about a minute the first time; later visits are instant). This page fills in by itself."));
        var again = frictionTimer = setTimeout(function () { if (frictionTimer === again && document.querySelector("h1") && document.querySelector("h1").textContent === "Friction and coach") views.friction(); }, 3000);
        return;
      }
      app.textContent = ""; add(app, el("h1", "", "Friction and coach"));
      if (d.computedAt) add(app, el("div", "dim", "computed " + String(d.computedAt).slice(11, 19) + " UTC" + (d.refreshing ? " · refreshing" : "")));
      var g = el("div", "grid"); var f = d.friction;
      add(g, card("Tool calls", f.calls, "last " + d.days + " days"), card("Failures", f.failures, f.calls ? Math.round(100 * f.failures / f.calls) + "% of calls" : "", f.failures ? "warn" : "ok"), card("Retried", f.retried, "same call again soon"));
      add(g, card("Gate 24h", d.digest.gate.allow + " / " + d.digest.gate.ask + " / " + d.digest.gate.deny, "allow / ask / deny"), card("Approvals 24h", d.digest.approvals.asked, d.digest.approvals.answered + " answered, " + d.digest.approvals.pending + " pending"));
      add(app, g, el("h2", "", "What keeps failing"));
      if (!f.items.length) add(app, el("div", "empty", "Nothing failing repeatedly."));
      else add(app, table(["tool", "failures", "retried", "sessions", "example", "receipts"], f.items.map(function (i) { return [i.tool, i.failures, i.retried, i.sessions, i.example, receipts(i.receipts)]; })));
      add(app, el("h2", "", "Coach suggestions (measured, none auto-applied)"));
      if (!d.suggestions.length) add(app, el("div", "empty", "No suggestion crosses its threshold."));
      else add(app, table(["kind", "suggestion", "n", "sessions", "receipts"], d.suggestions.map(function (s) { return [s.kind, s.text + (s.action ? "  → " + s.action : ""), s.n, s.sessions, receipts(s.receipts)]; })));
    }).catch(fail);
  };

  views.team = function () {
    api("/api/team").then(function (d) {
      app.textContent = ""; add(app, el("h1", "", "Team"));
      function hubBlock(title, h) {
        if (title) add(app, el("h2", "", "Hub · " + title));
        if (!h || !h.team) { add(app, el("div", "empty", title ? "Not synced yet: opengate team hub sync --hub-name " + title : "No team hub on this machine (opengate team hub create).")); return; }
        add(app, el("div", "banner", "Team " + h.team.id + " · owner " + h.team.owner + " · hub " + h.team.hub + " · you are " + h.me.name + " (" + h.me.role + ")"));
        add(app, el("h2", "", "Members (from the hub's last sync)"));
        add(app, table(["name", "device", "role", "last seen", "policy v", "events 7d"], (h.members || []).map(function (m) { return [m.name + (m.me ? " (you)" : ""), m.device, pill(m.role), m.lastSeen || "", m.policyVersion, m.events7d === null ? "" : m.events7d]; })));
        add(app, el("h2", "", "Team asks waiting" + (h.pending && h.pending.length ? "" : ": none")));
        if (h.pending && h.pending.length) add(app, table(["from", "tool", "needs", "have", "command"], h.pending.map(function (p) { return [p.requester, p.toolName, p.needed, p.have, p.summary]; })));
        if (h.approvals) add(app, el("div", "dim", "Approvals so far: " + h.approvals.approved + " approved, " + h.approvals.denied + " denied, " + h.approvals.expired + " expired"));
      }
      var named = d.hubs || [];
      hubBlock(named.length ? "default" : "", d.hub);
      named.forEach(function (x) { hubBlock(x.name, x.hub); });
      var l = d.local;
      if (l && l.members && l.members.length) { add(app, el("h2", "", "Signed-bundle roster")); add(app, table(["name", "roles", "fingerprint"], l.members.map(function (m) { return [m.name + (m.me ? " (you)" : ""), m.roles.join(", "), m.fingerprint]; }))); }
    }).catch(fail);
  };

  views.fleet = function () {
    function draw() {
      api("/api/fleet").then(function (d) {
        app.textContent = ""; add(app, el("h1", "", "Fleet"));
        var g = el("div", "grid"); add(g, card("Running", d.summary.running, "", d.summary.running ? "warn" : ""), card("Done", d.summary.done, "", "ok"), card("Failed", d.summary.failed, "", d.summary.failed ? "bad" : "")); add(app, g);
        if (!d.lanes.length) add(app, el("div", "empty", "No workflow or handoff lanes in the last 14 days (plan runs of opengate fleet run are listed under Conductor runs below). A lane appears when work is handed to another agent or a workflow step runs: opengate handoff --to <agent> --task '...' (a note for another agent), or opengate workflow start <name> --step '<kind>@<lane>:<title>' and then opengate todo --run <id> --lanes codex,omp (run its steps in lanes). This page refreshes by itself."));
        var wrap = el("div", "lanes fleet");
        d.lanes.forEach(function (l) {
          var box = el("div", "lane"); add(box, add(el("h3"), el("span", "", l.lane), el("span", "dim", l.running + " active / " + l.items.length)));
          l.items.slice(0, 15).forEach(function (i) {
            var c = el("div", "card"); var top = el("div", "row"); add(top, pill(i.status), el("span", "dim", dur(i.durationMs) + " · " + hm(i.startedAt)));
            add(c, top, el("div", "", i.title), el("div", "dim", i.outcome));
            if (i.gate) add(c, el("div", "dim", "gate: " + i.gate.allow + " allow, " + i.gate.ask + " ask, " + i.gate.deny + " deny"));
            if (i.tokens || i.costUsd) add(c, el("div", "dim", (i.tokens ? i.tokens + " tokens " : "") + (i.costUsd ? "$" + i.costUsd : "")));
            add(c, receipts(i.receipts)); box.appendChild(c);
          });
          wrap.appendChild(box);
        });
        app.appendChild(wrap);
        app.appendChild(live);
      }).catch(fail);
    }
    // Conductor runs (opengate fleet run): pushed over SSE as the state files change.
    var live = el("div", "conductor");
    function paint(d) {
      live.textContent = ""; add(live, el("h2", "", "Conductor runs"));
      if (!d.runs.length) { add(live, el("div", "empty", "No plan runs yet. Start one with: opengate fleet run <plan.json>")); return; }
      d.runs.forEach(function (r) {
        var c = el("div", "card"); var top = el("div", "row");
        add(top, pill(r.status), el("span", "dim", r.runId + " · " + r.name));
        add(c, top);
        r.steps.forEach(function (s) {
          var row = el("div", "row"); add(row, pill(s.status), el("span", "", s.id + " · " + s.lane + (s.host ? " @" + s.host : "")), el("span", "dim", (s.durationMs !== undefined ? dur(s.durationMs) : "") + (s.reason ? " — " + s.reason : "")));
          add(c, row);
        });
        live.appendChild(c);
      });
    }
    var es = new EventSource("/api/fleet/stream");
    es.onmessage = function (m) { try { paint(JSON.parse(m.data)); } catch (e) { /* ignore a bad frame */ } };
    draw(); setInterval(draw, 6000);
  };

  if (views[page]) views[page]();
})();
`;
