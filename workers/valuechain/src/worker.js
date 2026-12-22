/* ════════════════════════════════════════════════════════════════════
   valuechain — builds each sector's value chain from its constituents'
   annual reports, and serves it to the sector detail page.

   Every 2 minutes the cron does one reading step for each of the next
   STEPS_PER_TICK sectors (round-robin, in parallel), so all sectors fill in within a few hours and a quiet
   year costs nothing:

     1. Members  — daily sync of the sector's constituents and weights
                   from the sectorscope worker (/constituents/:sector).
     2. Deep     — the top DEEP_COUNT constituents by weight get a full
                   read of their annual report (Gemini, PDF in context).
                   A missing or useless report is skipped and the next
                   constituent by weight takes its place.
     3. Merge    — once the deep reads are in, Gemini merges them into
                   stages, companies and links (only facts from the reads,
                   each with its report page).
     4. Short    — every other constituent gets a short read that places
                   it on the existing stages.
     5. Assemble — base chain + placements, filtered to CURRENT members,
                   so a company that leaves the index drops off and a new
                   one is read and placed on its own.

   Routes:
     GET  /chain/:sector          public, the assembled chain (404 if none)
     GET  /admin/status           x-admin-key
     POST /admin/step?sector=     x-admin-key, run one step now
     POST /admin/ar-url           x-admin-key, {symbol, fy, url} manual PDF link
     POST /admin/reset?sector=&symbol=&tier=   x-admin-key, forget a read
   ════════════════════════════════════════════════════════════════════ */

var SECTORS = ['Infra','Realty','Bank','PSU Bank','IT','Auto','FMCG','Energy','Metals',
  'Pharma','Fin Services','Defence','Healthcare','Oil & Gas','Cons. Durables'];

var GEMINI = 'https://generativelanguage.googleapis.com';
var DAY = 86400000;

export default {
  async fetch(req, env, ctx) {
    var url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors() });
    try {
      var m = url.pathname.match(/^\/chain\/(.+)$/);
      if (m && req.method === 'GET') return getChain(env, decodeURIComponent(m[1]));
      if (url.pathname.indexOf('/admin/') === 0) {
        if (!env.ADMIN_KEY || req.headers.get('x-admin-key') !== env.ADMIN_KEY) return json({ error: 'Forbidden' }, 403);
        if (url.pathname === '/admin/status') return json(await status(env));
        if (url.pathname === '/admin/step' && req.method === 'POST') {
          var sector = url.searchParams.get('sector');
          if (SECTORS.indexOf(sector) < 0) return json({ error: 'unknown sector' }, 400);
          return json(await stepSector(env, sector, true));
        }
        if (url.pathname === '/admin/ar-url' && req.method === 'POST') {
          var b = await req.json();
          if (!b || !b.symbol || !b.fy || !/^https:\/\//.test(b.url || '')) return json({ error: 'need symbol, fy, https url' }, 400);
          await env.VC_DB.prepare('INSERT OR REPLACE INTO vc_ar_override(symbol,fy,url) VALUES(?,?,?)').bind(b.symbol, String(b.fy), b.url).run();
          return json({ ok: true });
        }
        if (url.pathname === '/admin/reset' && req.method === 'POST') {
          var q = url.searchParams;
          await env.VC_DB.prepare('DELETE FROM vc_reads WHERE sector=? AND symbol=? AND tier=?')
            .bind(q.get('sector'), q.get('symbol'), q.get('tier') || 'deep').run();
          return json({ ok: true });
        }
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500, true);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env));
  }
};

/* ── HTTP helpers ── */
function cors() {
  return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,x-admin-key' };
}
function json(o, status, noStore) {
  var h = Object.assign({ 'content-type': 'application/json' }, cors());
  if (noStore || (status && status >= 400)) h['Cache-Control'] = 'no-store';
  return new Response(JSON.stringify(o), { status: status || 200, headers: h });
}
function now() { return new Date().toISOString(); }
function later(ms) { return new Date(Date.now() + ms).toISOString(); }

async function getChain(env, sector) {
  var row = await env.VC_DB.prepare('SELECT json FROM vc_out WHERE sector=?').bind(sector).first();
  if (!row) return json({ error: 'no chain yet' }, 404);
  return new Response(row.json, { headers: Object.assign({ 'content-type': 'application/json',
    'Cache-Control': 'public, max-age=600, s-maxage=3600' }, cors()) });
}

/* ── State ── */
async function getState(env, k) {
  var r = await env.VC_DB.prepare('SELECT v FROM vc_state WHERE k=?').bind(k).first();
  return r ? r.v : null;
}
async function setState(env, k, v) {
  await env.VC_DB.prepare('INSERT OR REPLACE INTO vc_state(k,v) VALUES(?,?)').bind(k, String(v)).run();
}

function targetFY(env) {
  if (env.VC_FY) return String(env.VC_FY);
  var d = new Date(), y = d.getUTCFullYear();
  return String(d.getUTCMonth() >= 9 ? y : y - 1);   /* Oct onwards: this year's reports are out */
}
function deepCount(env) { return Math.max(3, parseInt(env.DEEP_COUNT || '10', 10) || 10); }

/* ── Cron: one step for the first sector (from the cursor) that has work ── */
/* Each run takes one step for each of the next STEPS_PER_TICK sectors
   (default 5), in parallel — different sectors touch different rows, so
   they don't collide. With the 2-minute cron, all sectors fill in within
   a few hours. */
async function tick(env) {
  var want = Math.max(1, Math.min(SECTORS.length, parseInt(env.STEPS_PER_TICK || '5', 10) || 5));
  var start = parseInt(await getState(env, 'cursor') || '0', 10) || 0;
  var picks = [];
  for (var i = 0; i < want; i++) picks.push(SECTORS[(start + i) % SECTORS.length]);
  await setState(env, 'cursor', (start + want) % SECTORS.length);
  var results = await Promise.all(picks.map(function (sec) {
    return stepSector(env, sec, false).then(function (r) {
      if (r.did !== 'nothing') console.log('[valuechain]', sec, JSON.stringify(r));
      return r;
    }, function (e) { console.error('[valuechain]', sec, e.message); return { sector: sec, did: 'error' }; });
  }));
  return results;
}

async function stepSector(env, sector, force) {
  var synced = await syncMembers(env, sector, force);
  var fy = targetFY(env);
  var act = await nextAction(env, sector, fy);
  var result = { sector: sector, fy: fy, did: act.act, symbol: act.symbol || null };
  if (act.act === 'deep') result.status = await deepRead(env, sector, fy, act.symbol, act.company);
  else if (act.act === 'merge') result.status = await merge(env, sector, fy, act.ok);
  else if (act.act === 'short') result.status = await shortRead(env, sector, fy, act.symbol, act.company, act.chain);
  if (act.act !== 'nothing' || synced) {
    result.assembled = await assemble(env, sector, fy);
    if (act.act === 'nothing' && synced) result.did = 'members';
  }
  return result;
}

/* ── 1. Members ── */
async function syncMembers(env, sector, force) {
  var key = 'members:' + sector;
  var last = await getState(env, key);
  if (!force && last && Date.now() - Date.parse(last) < DAY) return false;
  var res = await env.SECTORSCOPE.fetch('https://sectorscope/constituents/' + encodeURIComponent(sector),
    { headers: { Origin: 'https://sectorscope.in' } });
  if (!res.ok) { console.warn('[valuechain] members', sector, res.status); return false; }
  var j = await res.json();
  var stocks = (j && j.stocks) || [];
  if (!stocks.length) return false;   /* never wipe members on an empty/odd answer */
  stocks = stocks.slice().sort(function (a, b) { return (b.weight || 0) - (a.weight || 0); });
  var old = await env.VC_DB.prepare('SELECT symbol FROM vc_members WHERE sector=?').bind(sector).all();
  var before = (old.results || []).map(function (r) { return r.symbol; }).sort().join(',');
  var after = stocks.map(function (s) { return s.symbol; }).sort().join(',');
  var t = now();
  var stmts = [env.VC_DB.prepare('DELETE FROM vc_members WHERE sector=?').bind(sector)];
  stocks.forEach(function (s, i) {
    stmts.push(env.VC_DB.prepare('INSERT INTO vc_members(sector,symbol,weight,rank,seen_at) VALUES(?,?,?,?,?)')
      .bind(sector, s.symbol, s.weight || 0, i + 1, t));
  });
  await env.VC_DB.batch(stmts);
  await setState(env, key, t);
  return before !== after;   /* membership changed → reassemble */
}

async function members(env, sector) {
  var r = await env.VC_DB.prepare('SELECT symbol,weight,rank FROM vc_members WHERE sector=? ORDER BY rank').bind(sector).all();
  return r.results || [];
}

/* ── What to do next for a sector ── */
async function nextAction(env, sector, fy) {
  var mem = await members(env, sector);
  if (!mem.length) return { act: 'nothing' };
  var rows = await env.VC_DB.prepare('SELECT symbol,tier,status,next_try,chain_ver FROM vc_reads WHERE sector=? AND fy=?').bind(sector, fy).all();
  var reads = {};
  (rows.results || []).forEach(function (r) { reads[r.symbol + '|' + r.tier] = r; });
  var due = function (r) { return !r || ((r.status === 'retry' || r.status === 'no_ar' || r.status === 'failed') && r.next_try && r.next_try <= now()); };
  var settled = function (r) { return r && (r.status === 'ok' || r.status === 'unusable' || r.status === 'no_ar' || r.status === 'failed'); };

  /* Deep: walk by weight; a skipped company lets the next one in. */
  var need = deepCount(env), ok = [], waiting = false;
  for (var i = 0; i < mem.length && ok.length < need; i++) {
    var r = reads[mem[i].symbol + '|deep'];
    if (r && r.status === 'ok') { ok.push(mem[i].symbol); continue; }
    if (due(r)) return { act: 'deep', symbol: mem[i].symbol };
    if (!settled(r)) waiting = true;   /* a retry not yet due: wait for it before merging */
  }
  if (!ok.length) return { act: 'nothing' };

  var chain = await env.VC_DB.prepare('SELECT base_members,ver FROM vc_chains WHERE sector=? AND fy=?').bind(sector, fy).first();
  var key = ok.slice().sort().join(',');
  if (!chain || chain.base_members !== key) {
    if (ok.length >= Math.min(need, mem.length) || !waiting) return { act: 'merge', ok: ok };
    return { act: 'nothing' };
  }

  /* Short: everyone else, placed on this version of the chain. */
  for (var k = 0; k < mem.length; k++) {
    var s = mem[k].symbol;
    if (ok.indexOf(s) > -1) continue;
    var dr = reads[s + '|deep'];
    if (dr && dr.status === 'retry') continue;   /* may still join the deep set */
    var sr = reads[s + '|short'];
    if (due(sr) || (sr && sr.status === 'ok' && sr.chain_ver !== chain.ver)) return { act: 'short', symbol: s, chain: chain.ver };
  }
  return { act: 'nothing' };
}

async function saveRead(env, sector, fy, symbol, tier, status, body, note, chainVer) {
  var prev = await env.VC_DB.prepare('SELECT tries FROM vc_reads WHERE sector=? AND symbol=? AND fy=? AND tier=?').bind(sector, symbol, fy, tier).first();
  var tries = (prev && prev.tries || 0) + 1;
  var next = null;
  if (status === 'retry') {
    if (tries >= 5) { status = 'failed'; next = later(7 * DAY); }
    else next = later(Math.min(24, 2 * tries) * 3600000);
  } else if (status === 'no_ar' || status === 'failed') next = later(7 * DAY);
  if (status === 'ok' || status === 'unusable') tries = 0;
  await env.VC_DB.prepare('INSERT OR REPLACE INTO vc_reads(sector,symbol,fy,tier,status,body,note,tries,next_try,chain_ver,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .bind(sector, symbol, fy, tier, status, body ? JSON.stringify(body) : null, note || null, tries, next, chainVer || null, now()).run();
  return status;
}

/* ── Annual report PDF ── */
async function arPdf(env, symbol, fy) {
  var ov = await env.VC_DB.prepare('SELECT url FROM vc_ar_override WHERE symbol=? AND fy=?').bind(symbol, fy).first();
  var company = symbol;
  /* First choice: the indianapi worker's /annual (BSE-hosted PDF links), so
     NSE's datacenter blocking doesn't stall reading. NSE stays as fallback. */
  if (!ov && env.INDIANAPI) {
    try {
      var ir = await env.INDIANAPI.fetch('https://indianapi/annual?symbol=' + encodeURIComponent(symbol), { headers: { Origin: 'https://sectorscope.in' } });
      var ij = ir.ok ? await ir.json() : null;
      if (ij && Array.isArray(ij.annualReports)) {
        company = ij.name || ij.stockName || symbol;
        var pick = ij.annualReports.filter(function (a) { return new RegExp('\\b' + fy + '\\b').test(a.year || '') && /^https:\/\//.test(a.url || ''); })[0];
        if (pick) {
          var br = await fetch(pick.url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', 'Referer': 'https://www.bseindia.com/' } });
          var bct = br.headers.get('content-type') || '';
          if (br.ok && bct.indexOf('pdf') > -1) return { status: 'ok', res: br, company: company };
          try { await br.body.cancel(); } catch (e) {}
        }
      }
    } catch (e) { console.warn('[valuechain] indianapi', symbol, e && e.message); }
  }
  if (!ov) {
    var lr = await env.ANNUALREPORTS.fetch('https://annualreports/ar?symbol=' + encodeURIComponent(symbol));
    var lj = null;
    try { lj = await lr.json(); } catch (e) {}
    if (lj && lj.error && /no annual reports/i.test(lj.error)) return { status: 'no_ar' };
    if (!lj || !lj.years) return { status: 'retry', note: 'AR list ' + lr.status };
    company = lj.company || symbol;
    var hit = lj.years.some(function (y) { return String(y.toYr) === fy && (!y.type || y.type === 'pdf'); });
    if (!hit) return { status: 'no_ar', company: company };
  }
  var res = ov ? await fetch(ov.url, { headers: { 'User-Agent': 'Mozilla/5.0' } })
    : await env.ANNUALREPORTS.fetch('https://annualreports/ar?symbol=' + encodeURIComponent(symbol) + '&year=' + fy);
  var ct = res.headers.get('content-type') || '';
  if (!res.ok || ct.indexOf('pdf') < 0) {
    /* An upstream error (NSE 403 and the like) is never a finding about the report. */
    try { await res.body.cancel(); } catch (e) {}
    return { status: 'retry', note: 'PDF ' + res.status + ' ' + ct, company: company };
  }
  return { status: 'ok', res: res, company: company };
}

/* ── Gemini: upload the PDF, ask, delete ── */
async function geminiOnPdf(env, pdfRes, name, prompt) {
  var key = env.GEMINI_API_KEY;
  var len = pdfRes.headers.get('content-length');
  var body = pdfRes.body;
  if (!len) { body = await pdfRes.arrayBuffer(); len = String(body.byteLength); }
  var start = await fetch(GEMINI + '/upload/v1beta/files?key=' + key, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': len, 'X-Goog-Upload-Header-Content-Type': 'application/pdf',
      'content-type': 'application/json' },
    body: JSON.stringify({ file: { display_name: name } })
  });
  var upUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !upUrl) throw transient('Gemini upload start ' + start.status);
  var up = await fetch(upUrl, { method: 'POST',
    headers: { 'Content-Length': len, 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: body });
  var uj = await up.json().catch(function () { return null; });
  if (!up.ok || !uj || !uj.file) throw transient('Gemini upload ' + up.status);
  var file = uj.file;
  try {
    for (var i = 0; i < 30 && file.state === 'PROCESSING'; i++) {
      await new Promise(function (r) { setTimeout(r, 2000); });
      var g = await fetch(GEMINI + '/v1beta/' + file.name + '?key=' + key);
      file = await g.json();
    }
    if (file.state !== 'ACTIVE') throw transient('Gemini file ' + file.state);
    var text = await genWithFallback(env, env.GEMINI_MODEL || 'gemini-flash-latest,gemini-3.5-flash-lite,gemini-4-hydrogen,gemini-helium', {
      contents: [{ role: 'user', parts: [{ file_data: { mime_type: 'application/pdf', file_uri: file.uri } }, { text: prompt }] }],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json', maxOutputTokens: 32768 }
    });
    return parseJson(text);
  } finally {
    fetch(GEMINI + '/v1beta/' + file.name + '?key=' + key, { method: 'DELETE' }).catch(function () {});
  }
}
/* Gemini generateContent, walking a comma-separated model list: a model that
   is busy (429/500/503) gets one retry, then the next model is tried. */
async function genWithFallback(env, list, body) {
  var models = String(list).split(',').map(function (m) { return m.trim(); }).filter(Boolean);
  var lastStatus = 0;
  for (var m = 0; m < models.length; m++) {
    for (var a = 0; a < 2; a++) {
      var res = await fetch(GEMINI + '/v1beta/models/' + models[m] + ':generateContent', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify(body)
      });
      if (res.ok) {
        var j = await res.json().catch(function () { return null; });
        if (j) {
          var parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
          return parts.filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('');
        }
      }
      lastStatus = res.status;
      if ([401, 402, 403].indexOf(res.status) >= 0) throw transient('Gemini ' + res.status);
      if ([429, 500, 502, 503, 504, 524].indexOf(res.status) < 0) break;
      if (a === 0) await new Promise(function (r) { setTimeout(r, 2000); });
    }
    console.warn('[valuechain] model busy/failed, falling back from', models[m], lastStatus);
  }
  throw transient('Gemini generate ' + lastStatus);
}
function transient(msg) { var e = new Error(msg); e.transient = true; return e; }
function parseJson(text) {
  var t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch (e) { throw transient('model returned non-JSON'); }
}

/* ── 2. Deep read ── */
function deepPrompt(sector, symbol, company, fy) {
  return 'You are reading the FY' + fy + ' annual report of ' + company + ' (NSE: ' + symbol + '), a constituent of the Nifty ' + sector + ' index.\n'
    + 'Use ONLY this report. Do not add anything from outside knowledge.\n'
    + 'Return JSON with exactly these keys:\n'
    + '{"usable":true,"reason":"","name":"short company name",\n'
    + ' "activities":[{"what":"one step of its business, plain words","page":12}],\n'
    + ' "inputs":[{"what":"what it buys or depends on","from":"named supplier or source, or null","page":12}],\n'
    + ' "outputs":[{"what":"what it sells or delivers","to":"named customer, buyer or market, or null","page":12}],\n'
    + ' "partners":[{"name":"company or body named in the report","relation":"how they are connected","page":12}],\n'
    + ' "in_house":[{"from_step":"","to_step":"","what":"","page":12}],\n'
    + ' "programmes":[{"name":"named product or programme","role":"what this company does for it","page":12}]}\n'
    + 'Rules: every item cites the PDF page it appears on. Leave out anything the report does not state. '
    + 'Each "what" under 20 words. At most 12 items per list. '
    + 'Set usable to false, with a reason, only if this is not the company\'s annual report or it says nothing about its products, inputs or customers.';
}

async function deepRead(env, sector, fy, symbol) {
  try {
    var pdf = await arPdf(env, symbol, fy);
    if (pdf.status !== 'ok') return saveRead(env, sector, fy, symbol, 'deep', pdf.status, null, pdf.note);
    var out = await geminiOnPdf(env, pdf.res, symbol + ' FY' + fy, deepPrompt(sector, symbol, pdf.company, fy));
    if (!out || typeof out !== 'object') throw transient('empty read');
    if (out.usable === false) return saveRead(env, sector, fy, symbol, 'deep', 'unusable', null, String(out.reason || '').slice(0, 300));
    var facts = ['activities', 'inputs', 'outputs', 'partners', 'programmes'].reduce(function (n, k) { return n + ((out[k] || []).length); }, 0);
    if (facts < 3) return saveRead(env, sector, fy, symbol, 'deep', 'unusable', null, 'too few facts');
    out.symbol = symbol; out.company = pdf.company;
    return saveRead(env, sector, fy, symbol, 'deep', 'ok', out);
  } catch (e) {
    return saveRead(env, sector, fy, symbol, 'deep', 'retry', null, String(e && e.message || e).slice(0, 300));
  }
}

/* ── 3. Merge (Gemini, text only) ── */
function mergePrompt(sector, fy, reads) {
  return 'Build the value chain of the Nifty ' + sector + ' index from these readings of FY' + fy + ' annual reports. '
    + 'Each reading is one constituent\'s report, with page numbers. Use ONLY these facts: no outside knowledge, no template.\n\n'
    + 'Return JSON only, exactly this shape:\n'
    + '{"find":"one sentence, under 30 words: the main thing the map shows",\n'
    + ' "cols":["stage names in flow order, 3 to 8 of them, each 1 to 3 plain words"],\n'
    + ' "nodes":[{"id":"unique short slug","co":"lowercase NSE symbol for a constituent, or null for an outside company, body or market","col":0,"label":"under 24 characters"}],\n'
    + ' "edges":[{"from":"node id","to":"node id","text":"under 14 words","src":"SYMBOL AR p.N","kind":"d"}],\n'
    + ' "cos":{"<lowercase symbol>":{"name":"company name","role":"under 25 words: where it sits and what it does"}},\n'
    + ' "gaps":["2 to 5 short sentences on what the reports did not say that limits this map"]}\n\n'
    + 'Rules:\n'
    + '- Stages come from what the companies actually do. A sector may branch and converge; it may hold several chains side by side.\n'
    + '- A constituent gets one node in EACH stage it works in. Outside names appear only if a reading names them.\n'
    + '- Merge steps that two reports describe in different words into one stage.\n'
    + '- kind "d": a link one report states. kind "p": two reports name the same programme or product, joining them (src lists both, joined by " · "). kind "i": the same company between two of its own stages.\n'
    + '- Every edge cites its page. No edge without a fact behind it.\n'
    + '- Edges run from earlier stages to later ones.\n\n'
    + 'Readings:\n' + JSON.stringify(reads);
}

async function geminiText(env, prompt) {
  var text = await genWithFallback(env, env.MERGE_MODEL || 'gemini-flash-latest,gemini-4-hydrogen,gemini-3.5-flash-lite', {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.1, responseMimeType: 'application/json', maxOutputTokens: 32000 } });
  return parseJson(text);
}

/* Keep only what holds together; refuse a chain that doesn't. */
function cleanChain(c, symbols) {
  if (!c || !Array.isArray(c.cols) || c.cols.length < 2 || !Array.isArray(c.nodes) || !Array.isArray(c.edges)) throw transient('chain shape');
  var cos = symbols.map(function (s) { return s.toLowerCase(); });
  var ids = {};
  var nodes = c.nodes.filter(function (n) {
    if (!n || typeof n.id !== 'string' || ids[n.id]) return false;
    if (!(n.col >= 0 && n.col < c.cols.length)) return false;
    if (n.co && cos.indexOf(String(n.co).toLowerCase()) < 0) n.co = null;
    n.co = n.co ? String(n.co).toLowerCase() : null;
    n.label = String(n.label || n.id).slice(0, 40);
    ids[n.id] = n; return true;
  });
  var edges = c.edges.filter(function (e) {
    return e && ids[e.from] && ids[e.to] && e.from !== e.to && typeof e.src === 'string' && e.src
      && ['d', 'p', 'i'].indexOf(e.kind) > -1;
  }).map(function (e) { return { from: e.from, to: e.to, text: String(e.text || '').slice(0, 160), src: e.src.slice(0, 80), kind: e.kind }; });
  if (!nodes.some(function (n) { return n.co; }) || !edges.length) throw transient('chain empty');
  var outCos = {};
  Object.keys(c.cos || {}).forEach(function (k) {
    var kk = k.toLowerCase();
    if (cos.indexOf(kk) > -1 && c.cos[k]) outCos[kk] = { name: String(c.cos[k].name || kk).slice(0, 60), role: String(c.cos[k].role || '').slice(0, 220) };
  });
  return { find: String(c.find || '').slice(0, 240), cols: c.cols.map(function (t) { return String(t).slice(0, 30); }),
    nodes: nodes.map(function (n) { return { id: n.id, co: n.co, col: n.col, label: n.label }; }), edges: edges, cos: outCos,
    gaps: (c.gaps || []).slice(0, 6).map(function (g) { return String(g).slice(0, 240); }) };
}

async function merge(env, sector, fy, ok) {
  var rows = await env.VC_DB.prepare('SELECT symbol,body FROM vc_reads WHERE sector=? AND fy=? AND tier=\'deep\' AND status=\'ok\'').bind(sector, fy).all();
  var reads = (rows.results || []).filter(function (r) { return ok.indexOf(r.symbol) > -1; }).map(function (r) { return JSON.parse(r.body); });
  try {
    var chain = cleanChain(await geminiText(env, mergePrompt(sector, fy, reads)), ok);
    var prev = await env.VC_DB.prepare('SELECT ver FROM vc_chains WHERE sector=? AND fy=?').bind(sector, fy).first();
    var ver = (prev && prev.ver || 0) + 1;
    await env.VC_DB.prepare('INSERT OR REPLACE INTO vc_chains(sector,fy,base,base_members,ver,built_at) VALUES(?,?,?,?,?,?)')
      .bind(sector, fy, JSON.stringify(chain), ok.slice().sort().join(','), ver, now()).run();
    return 'ok v' + ver;
  } catch (e) {
    return 'merge failed, will retry: ' + String(e && e.message || e).slice(0, 200);   /* nothing stored */
  }
}

/* ── 4. Short read ── */
function shortPrompt(sector, symbol, company, fy, chain) {
  var stages = chain.cols.map(function (t, i) { return i + ': ' + t; }).join('\n');
  var labels = Array.from(new Set(chain.nodes.map(function (n) { return n.label; }))).join(', ');
  return 'You are reading the FY' + fy + ' annual report of ' + company + ' (NSE: ' + symbol + '), a smaller constituent of the Nifty ' + sector + ' index.\n'
    + 'The sector\'s value chain has these stages:\n' + stages + '\n'
    + 'Companies and bodies already on the map: ' + labels + '\n\n'
    + 'Using ONLY this report, answer in JSON:\n'
    + '{"usable":true,"reason":"","name":"short company name","role":"under 25 words: what it does in this chain",\n'
    + ' "stages":[stage numbers where it works],\n'
    + ' "links":[{"dir":"to or from","label":"a name from the list above, spelled the same, or a new name the report gives","new_stage":null,"text":"under 14 words","page":12}]}\n'
    + 'Rules: at most 6 links, each with its page. For a new name, set new_stage to the stage number it belongs in. '
    + 'Set usable to false, with a reason, only if this is not the company\'s annual report or it says nothing about what it makes or sells.';
}

async function shortRead(env, sector, fy, symbol, company, ver) {
  var row = await env.VC_DB.prepare('SELECT base FROM vc_chains WHERE sector=? AND fy=?').bind(sector, fy).first();
  if (!row) return 'no chain';
  var chain = JSON.parse(row.base);
  try {
    var pdf = await arPdf(env, symbol, fy);
    if (pdf.status !== 'ok') return saveRead(env, sector, fy, symbol, 'short', pdf.status, null, pdf.note, ver);
    var out = await geminiOnPdf(env, pdf.res, symbol + ' FY' + fy + ' short', shortPrompt(sector, symbol, pdf.company, fy, chain));
    if (!out || out.usable === false) return saveRead(env, sector, fy, symbol, 'short', 'unusable', null, String(out && out.reason || '').slice(0, 300), ver);
    var st = (out.stages || []).filter(function (s) { return s >= 0 && s < chain.cols.length; });
    if (!st.length) return saveRead(env, sector, fy, symbol, 'short', 'unusable', null, 'no stage', ver);
    out.stages = st; out.symbol = symbol; out.company = pdf.company;
    return saveRead(env, sector, fy, symbol, 'short', 'ok', out, null, ver);
  } catch (e) {
    return saveRead(env, sector, fy, symbol, 'short', 'retry', null, String(e && e.message || e).slice(0, 300), ver);
  }
}

/* ── 5. Assemble: base + placements, current members only ── */
async function assemble(env, sector, fy) {
  var row = await env.VC_DB.prepare('SELECT base,ver,base_members FROM vc_chains WHERE sector=? AND fy=?').bind(sector, fy).first();
  if (!row) return false;   /* keep last year's output until this year's chain exists */
  var c = JSON.parse(row.base);
  var mem = (await members(env, sector)).map(function (m) { return m.symbol.toLowerCase(); });
  var shorts = await env.VC_DB.prepare('SELECT symbol,body FROM vc_reads WHERE sector=? AND fy=? AND tier=\'short\' AND status=\'ok\' AND chain_ver=?')
    .bind(sector, fy, row.ver).all();
  var nodes = c.nodes.slice(), edges = c.edges.slice(), cos = Object.assign({}, c.cos), placed = [];
  var byLabel = function (label, notCo) {
    var l = String(label || '').toLowerCase().trim();
    return nodes.filter(function (n) { return n.label.toLowerCase() === l && n.co !== notCo; })[0];
  };
  (shorts.results || []).forEach(function (r) {
    var s = JSON.parse(r.body), co = s.symbol.toLowerCase();
    if (mem.indexOf(co) < 0 || cos[co]) return;
    var mine = s.stages.slice().sort(function (a, b) { return a - b; }).map(function (col) {
      var n = { id: co + '@' + col, co: co, col: col, label: String(s.name || s.symbol).slice(0, 40) };
      nodes.push(n); return n;
    });
    cos[co] = { name: String(s.name || s.company || s.symbol).slice(0, 60), role: String(s.role || '').slice(0, 220) };
    placed.push(s.symbol);
    (s.links || []).slice(0, 6).forEach(function (lk, i) {
      var other = byLabel(lk.label, co);
      if (!other && lk.new_stage != null && lk.new_stage >= 0 && lk.new_stage < c.cols.length && lk.label) {
        other = { id: co + '-x' + i, co: null, col: lk.new_stage, label: String(lk.label).slice(0, 40) };
        nodes.push(other);
      }
      if (!other || !lk.page) return;
      var self = lk.dir === 'from' ? mine[0] : mine[mine.length - 1];
      edges.push({ from: lk.dir === 'from' ? other.id : self.id, to: lk.dir === 'from' ? self.id : other.id,
        text: String(lk.text || '').slice(0, 160), src: s.symbol + ' AR p.' + lk.page, kind: 'd' });
    });
  });
  /* Drop anyone who has left the index, then anything left hanging. */
  var keep = {};
  nodes = nodes.filter(function (n) { return !n.co || mem.indexOf(n.co) > -1; });
  nodes.forEach(function (n) { keep[n.id] = 1; });
  edges = edges.filter(function (e) { return keep[e.from] && keep[e.to]; });
  var linked = {};
  edges.forEach(function (e) { linked[e.from] = 1; linked[e.to] = 1; });
  nodes = nodes.filter(function (n) { return n.co || linked[n.id]; });
  Object.keys(cos).forEach(function (k) { if (mem.indexOf(k) < 0) delete cos[k]; });
  var read = row.base_members.split(',').filter(function (s) { return mem.indexOf(s.toLowerCase()) > -1; });
  var out = { v: 1, sector: sector, source: 'FY' + fy.slice(2) + ' annual reports', asof: 'FY' + fy.slice(2),
    read: read, placed: placed, find: c.find, cols: c.cols, nodes: nodes, edges: edges, cos: cos, gaps: c.gaps, built_at: now() };
  await env.VC_DB.prepare('INSERT OR REPLACE INTO vc_out(sector,fy,json,updated_at) VALUES(?,?,?,?)').bind(sector, fy, JSON.stringify(out), now()).run();
  return true;
}

/* ── Status for the admin ── */
async function status(env) {
  var fy = targetFY(env);
  var r = await env.VC_DB.prepare('SELECT sector,tier,status,COUNT(*) n FROM vc_reads WHERE fy=? GROUP BY sector,tier,status').bind(fy).all();
  var c = await env.VC_DB.prepare('SELECT sector,ver,built_at FROM vc_chains WHERE fy=?').bind(fy).all();
  var m = await env.VC_DB.prepare('SELECT sector,COUNT(*) n FROM vc_members GROUP BY sector').all();
  var out = { fy: fy, sectors: {} };
  SECTORS.forEach(function (s) { out.sectors[s] = { members: 0, reads: {}, chain: null }; });
  (m.results || []).forEach(function (x) { if (out.sectors[x.sector]) out.sectors[x.sector].members = x.n; });
  (r.results || []).forEach(function (x) { if (out.sectors[x.sector]) out.sectors[x.sector].reads[x.tier + ':' + x.status] = x.n; });
  (c.results || []).forEach(function (x) { if (out.sectors[x.sector]) out.sectors[x.sector].chain = { ver: x.ver, built_at: x.built_at }; });
  return out;
}

