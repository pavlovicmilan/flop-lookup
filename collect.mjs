// FLOP testnet miner lookup collector. Read-only: it only GETs public endpoints
// and one read-only JSON-RPC storage query. No keys, no signing.
// Writes data/lookup.json (what the lookup page reads) and appends data/network-history.csv.
import fs from 'node:fs';

const UA = 'curl/8.5.0';
const INDEXER = 'https://mailbox.testnet.flop.network';
const SCAN = 'https://testnet.flopscan.io';
const GATEWAY = 'https://gateway.testnet.flop.network';
const RPC = 'https://testnet.flop.network';
const RELEASES = 'https://flop.network/releases.json';
const PROFILE_MAX_AGE_H = Number(process.env.PROFILE_MAX_AGE_H || 2);
const CONCURRENCY = 6;

fs.mkdirSync('data', {recursive: true});
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {headers: {'user-agent': UA, accept: 'application/json'}, signal: AbortSignal.timeout(30000)});
      if (r.ok) return await r.json();
      last = new Error(`${r.status} ${url}`);
    } catch (e) { last = e; }
    await sleep(1500 * (i + 1));
  }
  throw last;
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({length: n}, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (e) { out[k] = null; } }
  }));
  return out;
}

const status = {indexer: false, flopscan: false, gateway: false, rpc: false};

// 1. Models: hash -> name
const models = {};
const modelInfo = [];
try {
  const g = await getJSON(`${GATEWAY}/v1/models`);
  for (const m of g.data || []) {
    const x = m['x-flop'] || {};
    const h = x.model_hash;
    if (h) {
      models[h] = m.name || m.id;
      const {price_sources, zero_data_retention, measurements, ...rest} = x;
      const ps = price_sources || [];
      modelInfo.push({id: m.id, name: m.name, created: m.created, owned_by: m.owned_by, context_length: m.context_length,
        healthy_miners: ps.length, gn_per_prompt_token: ps[0]?.gn_per_prompt_token ?? null, gn_per_completion_token: ps[0]?.gn_per_completion_token ?? null,
        flop_per_gn: ps[0]?.flop_per_gn ?? null, capacity_tpm_measured: measurements?.capacity_tpm?.value ?? null, ...rest});
    }
  }
  status.gateway = true;
} catch (e) { log('gateway failed', e.message); }
// The gateway lists only models it serves right now. Flop's release list names the rest.
try {
  const r = await getJSON(RELEASES);
  for (const [h, x] of Object.entries(r.models || {})) if (x?.name && !models[h]) models[h] = x.name.split('/').pop();
} catch (e) { log('release list failed', e.message); }

// 2. Offers: every live offer, paged; then per model to catch any cap
const offers = new Map(); // miner -> record
let offersTotal = null;
const seenOffers = new Set(); // signatures, so an offer read twice counts once
function addOffer(x) {
  const o = x.offer; if (!o?.miner) return;
  const r = x.onChainFacts?.reliability || {};
  const rec = offers.get(o.miner) || {a: o.miner, m: new Set(), st: 0, to: 0, of: 0, gn: 0, lp: null};
  rec.m.add(o.modelHash);
  rec.st = Math.max(rec.st, r.settledCount || 0);
  rec.to = Math.max(rec.to, r.timeoutCount || 0);
  rec.of = Math.max(rec.of, r.offerOpenFailedCount || 0);
  rec.gn = Math.max(rec.gn, Number(r.settledVolumeGn || 0));
  const lp = x.onChainFacts?.recentPaidSettlementAt;
  if (lp && (!rec.lp || lp > rec.lp)) rec.lp = lp;
  offers.set(o.miner, rec);
  seenOffers.add(x.minerSignature || `${o.miner}:${o.nonce}`);
}
async function pageOffers(q) {
  let total = null;
  // The indexer caps a page at 100 whatever limit asks for, so step by what it returned.
  for (let off = 0; off < 50000;) {
    const j = await getJSON(`${INDEXER}/api/session-offers?${q}limit=100&offset=${off}`, 5);
    const rows = j.data || [];
    total = j.pagination?.total ?? total;
    rows.forEach(addOffer);
    if (!j.pagination?.hasMore || !rows.length) break;
    off += rows.length;
    await sleep(100);
  }
  return total;
}
try {
  offersTotal = await pageOffers('');
  for (const h of Object.keys(models)) { try { await pageOffers(`model=${h}&`); } catch (e) { log('model page failed', h); } }
  status.indexer = true;
} catch (e) { log('indexer failed', e.message); }
log('offers', seenOffers.size, 'miners', offers.size, 'total', offersTotal);

// 3. Profiles from FLOPScan (GPU, worker, sessions). Re-read when older than PROFILE_MAX_AGE_H.
let prev = {};
try { prev = JSON.parse(fs.readFileSync('data/lookup.json', 'utf8')); } catch {}
const prevProfiles = new Map((prev.miners || []).map((m) => [m.a, m]));
const prevAt = prev.profilesAt ? Date.parse(prev.profilesAt) : 0;
const watchMissing = () => false;
const crawl = Date.now() - prevAt > PROFILE_MAX_AGE_H * 3600e3 || process.env.FORCE_PROFILES === '1';
let profilesAt = prev.profilesAt || null;
let watch = [];
try { watch = fs.readFileSync('watch.txt', 'utf8').split(/\s+/).filter((x) => /^[1-9A-HJ-NP-Za-km-z]{46,48}$/.test(x)); } catch {}
const addrs = [...new Set([...offers.keys(), ...prevProfiles.keys(), ...watch])];
const profiles = new Map();
if (crawl) {
  log('crawling profiles', addrs.length);
  const res = await pool(addrs, CONCURRENCY, async (a) => {
    const d = await getJSON(`${SCAN}/api/miners/${a}`, 2);
    const gpus = d.declaredGpuInventory?.gpus || [];
    const sess = (d.work?.recentSessions || []).map((s) => [
      Math.round((s.openedAt || 0) / 1000),
      s.status === 'settled' ? 'S' : s.status === 'timedout' ? 'T' : (s.status || '?').slice(0, 8),
      s.minerPaid ? Number(BigInt(s.minerPaid) / 1000000000000n) / 1e6 : 0,
      s.modelHash || null,
      s.evidenceStatus || null,
      s.timeoutPath || null
    ]);
    return {a, g: gpus.map((x) => `${x.count}x ${x.name}`).join(' + ') || null,
      gm: gpus.reduce((t, x) => t + (x.memoryMib || 0) * (x.count || 1), 0) || null,
      v: d.workerBuild?.version || null, reg: d.registeredBlock || null,
      cap: d.calibration?.capGflopsPerSec || null, ws: d.work?.settled ?? null,
      rw: d.totalRewards ? Number(BigInt(d.totalRewards) / 1000000000000n) / 1e6 : 0,
      act: !!d.isActive, sess};
  });
  res.forEach((p) => p && profiles.set(p.a, p));
  status.flopscan = profiles.size > 0;
  const fresh = profiles.size;
  // A read that failed keeps that miner's previous profile.
  for (const [a, m] of prevProfiles) if (!profiles.has(a)) profiles.set(a, m);
  if (fresh) profilesAt = new Date().toISOString();
  log('profiles ok', fresh, 'kept from before', profiles.size - fresh);
} else {
  for (const [a, m] of prevProfiles) profiles.set(a, m);
  status.flopscan = null; // not checked this run
}

// 4. Fee multiplier (read-only storage query)
let feeMultiplier = null;
try {
  const key = '0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc'; // TransactionPayment.NextFeeMultiplier
  const r = await fetch(RPC, {method: 'POST', headers: {'content-type': 'application/json', 'user-agent': UA},
    body: JSON.stringify({id: 1, jsonrpc: '2.0', method: 'state_getStorage', params: [key]}), signal: AbortSignal.timeout(20000)});
  const j = await r.json();
  if (j.result) {
    const hex = j.result.slice(2).match(/../g).reverse().join('');
    feeMultiplier = Number(BigInt('0x' + hex) / 10n ** 12n) / 1e6;
    status.rpc = true;
  }
} catch (e) { log('rpc failed', e.message); }
log('fee multiplier', feeMultiplier);

// 5. Merge and write
const miners = [];
for (const a of new Set([...offers.keys(), ...profiles.keys()])) {
  const o = offers.get(a); const p = profiles.get(a) || {};
  miners.push({a, m: o ? [...o.m] : (p.m || []), live: !!o,
    st: o?.st ?? p.st ?? null, to: o?.to ?? p.to ?? null, of: o?.of ?? p.of ?? null, gn: o?.gn ?? p.gn ?? null, lp: o?.lp ?? p.lp ?? null,
    g: p.g ?? null, gm: p.gm ?? null, v: p.v ?? null, reg: p.reg ?? null, cap: p.cap ?? null, ws: p.ws ?? null, rw: p.rw ?? null, act: p.act ?? null, sess: p.sess || []});
}
const now = new Date().toISOString();
const histLine = [now, feeMultiplier ?? '', status.indexer, status.flopscan ?? '', status.gateway, status.rpc, offersTotal ?? '', offers.size].join(',');
const hf = 'data/network-history.csv';
if (!fs.existsSync(hf)) fs.writeFileSync(hf, 'at,fee_multiplier,indexer_ok,flopscan_ok,gateway_ok,rpc_ok,offers_total,miners_with_offers\n');
fs.appendFileSync(hf, histLine + '\n');

const out = {generatedAt: now, profilesAt, status, feeMultiplier,
  coverage: {offersTotal, offersFetched: offersTotal == null ? seenOffers.size : Math.min(seenOffers.size, offersTotal), minersWithOffers: offers.size, minersWithProfiles: [...profiles.keys()].length},
  models, incidents: JSON.parse(fs.readFileSync('incidents.json', 'utf8')), miners};
fs.writeFileSync('data/lookup.json', JSON.stringify(out));
fs.writeFileSync('data/models.json', JSON.stringify(modelInfo, null, 1));
log('wrote', miners.length, 'miners', (fs.statSync('data/lookup.json').size / 1e6).toFixed(2), 'MB');
