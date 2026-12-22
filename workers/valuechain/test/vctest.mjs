// Offline test of the valuechain worker: fake D1 (node:sqlite), fake bindings, fake Gemini/Claude.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const W = (await import(pathToFileURL(path.resolve(process.argv[2])).href)).default;
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(process.argv[3], 'utf8'));
function stmt(sql) {
  let args = [];
  const o = {
    bind(...a) { args = a; return o; },
    async first() { return db.prepare(sql).get(...args) || null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() { db.prepare(sql).run(...args); return {}; },
    _run() { db.prepare(sql).run(...args); }
  };
  return o;
}
const VC_DB = { prepare: stmt, async batch(list) { db.exec('BEGIN'); list.forEach(s => s._run()); db.exec('COMMIT'); } };

let MEMBERS = ['BEL','HAL','BHARATFORG','SOLARINDS','DATAPATTNS','ASTRAMICRO','MTARTECH','MAZDOCK','BDL','COCHINSHIP','BEML','GRSE','ZENTEC'];
const NOAR = new Set(['DATAPATTNS']);      // no FY report → skip to next
const FLAKY = { MTARTECH: 1 };             // first PDF fetch fails (NSE 403)
const SECTORSCOPE = { async fetch(u, init) {
  if (!init || !init.headers || init.headers.Origin !== 'https://sectorscope.in') return new Response('{"error":"Forbidden"}', { status: 403 });
  return Response.json({ stocks: MEMBERS.map((s, i) => ({ symbol: s, weight: 30 - i })) });
} };
const ANNUALREPORTS = { async fetch(u) {
  const q = new URL(u).searchParams, sym = q.get('symbol');
  if (!q.get('year')) return Response.json({ company: sym + ' Ltd', years: [{ toYr: NOAR.has(sym) ? '2025' : '2026', type: 'pdf' }] });
  if (FLAKY[sym]) { FLAKY[sym]--; return Response.json({ error: 'NSE API 403' }, { status: 500 }); }
  return new Response('%PDF-1.7 ' + sym, { headers: { 'content-type': 'application/pdf', 'content-length': String(9 + sym.length) } });
} };

function mergeReply(prompt) {
    const reads = JSON.parse(prompt.split('Readings:\n')[1]);
    const nodes = reads.map(r => ({ id: r.symbol.toLowerCase(), co: r.symbol.toLowerCase(), col: 1, label: r.symbol === 'HAL' ? 'HAL' : r.symbol }));
    nodes.push({ id: 'navy', co: null, col: 2, label: 'Indian Navy' }, { id: 'bad', co: 'NOTAMEMBER', col: 9, label: 'x' });
    const edges = reads.map(r => ({ from: r.symbol.toLowerCase(), to: 'navy', text: 'sells', src: r.symbol + ' AR p.3', kind: 'd' }));
    edges.push({ from: 'ghost', to: 'navy', text: 'x', src: 'y', kind: 'd' });
    const chain = { find: 'f', cols: ['A', 'B', 'C'], nodes, edges, cos: Object.fromEntries(reads.map(r => [r.symbol, { name: r.symbol, role: 'r' }])), gaps: ['g'] };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(chain) }] } }] });
}
let calls = { upload: 0, gen: 0, claude: 0, del: 0 };
globalThis.fetch = async (u, init = {}) => {
  u = String(u);
  if (u.includes('/upload/v1beta/files')) { calls.upload++; return new Response('{}', { headers: { 'x-goog-upload-url': 'https://up/1' } }); }
  if (u === 'https://up/1') { const t = await new Response(init.body).text(); return Response.json({ file: { name: 'files/' + t.split(' ')[1], uri: 'u', state: 'ACTIVE' } }); }
  if (init.method === 'DELETE') { calls.del++; return new Response('{}'); }
  if (u.includes(':generateContent')) {
    calls.gen++;
    const b = JSON.parse(init.body);
    if (b.contents[0].parts.length === 1) { calls.claude++; return mergeReply(b.contents[0].parts[0].text); }
    const p = b.contents[0].parts[1].text;
    const sym = p.match(/NSE: (\w+)/)[1];
    const out = p.includes('smaller constituent')
      ? { usable: true, name: sym, role: 'makes things', stages: [1], links: [{ dir: 'to', label: 'HAL', text: 'parts to HAL', page: 9 }, { dir: 'to', label: 'Railways', new_stage: 2, text: 'coaches', page: 11 }] }
      : { usable: true, name: sym, activities: [{ what: 'x', page: 1 }], inputs: [{ what: 'y', from: null, page: 2 }], outputs: [{ what: 'z', to: 'Navy', page: 3 }] };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] });
  }
  throw new Error('unexpected fetch ' + u);
};

const env = { VC_DB, SECTORSCOPE, ANNUALREPORTS, VC_FY: '2026', DEEP_COUNT: '10', GEMINI_API_KEY: 'k', ADMIN_KEY: 'adm' };
const admin = (path, method = 'POST') => W.fetch(new Request('https://w' + path, { method, headers: { 'x-admin-key': 'adm' } }), env, {}).then(r => r.json());
const log = [];
for (let i = 0; i < 30; i++) {
  const r = await admin('/admin/step?sector=Defence');
  log.push(`${r.did}${r.symbol ? ' ' + r.symbol : ''}${r.status ? ' → ' + r.status : ''}`);
  if (r.did === 'nothing') break;
}
console.log(log.join('\n'));
// MTARTECH retry not due yet: make it due, step again
db.exec("UPDATE vc_reads SET next_try='2000-01-01' WHERE status='retry'");
for (let i = 0; i < 20; i++) { const r = await admin('/admin/step?sector=Defence'); console.log('after retry due:', r.did, r.symbol || '', r.status || ''); if (r.did === 'nothing') break; }

let out = await W.fetch(new Request('https://w/chain/Defence'), env, {}).then(r => r.json());
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok  ', m); };
assert(out.read.length === 10, 'deep set has 10 reads: ' + out.read.join(','));
assert(!out.read.includes('DATAPATTNS'), 'company without a FY report skipped');
assert(out.read.includes('COCHINSHIP'), 'next company by weight took its place');
assert(out.nodes.every(n => n.col < out.cols.length), 'no out-of-range nodes');
assert(!out.nodes.some(n => n.co === 'notamember'), 'non-member co cleaned');
assert(out.edges.every(e => out.nodes.find(n => n.id === e.from) && out.nodes.find(n => n.id === e.to)), 'every edge has both ends');
assert(out.read.includes('BEML') && out.placed.includes('GRSE') && out.placed.includes('ZENTEC'), 'rest placed by short read: ' + out.placed.join(','));
assert(out.nodes.some(n => n.label === 'Railways' && n.co === null), 'new outside name from a short read');
assert(calls.del === calls.gen - calls.claude, 'every uploaded file deleted (' + calls.del + '/' + calls.gen + ')');

// Index change: BEML leaves, NEWCO joins
MEMBERS = MEMBERS.filter(s => s !== 'BEML').concat(['NEWCO']);
for (let i = 0; i < 5; i++) { const r = await admin('/admin/step?sector=Defence'); console.log('after index change:', r.did, r.symbol || '', r.status || ''); if (r.did === 'nothing' || r.did === 'members') break; }
out = await W.fetch(new Request('https://w/chain/Defence'), env, {}).then(r => r.json());
assert(!out.nodes.some(n => n.co === 'beml') && !out.cos.beml, 'leaver removed');
assert(out.nodes.some(n => n.co === 'newco'), 'joiner read and placed');

// Auth + 404
const r403 = await W.fetch(new Request('https://w/admin/status'), env, {});
assert(r403.status === 403, 'admin needs key');
const r404 = await W.fetch(new Request('https://w/chain/Auto'), env, {});
assert(r404.status === 404, 'no chain → 404');
const st = await admin('/admin/status', 'GET');
console.log(JSON.stringify(st.sectors.Defence));
