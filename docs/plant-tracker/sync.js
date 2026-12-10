/* Sprout cloud sync — one shared garden across phones, via a user-provided
   Supabase project.

   Local-first: IndexedDB is the source of truth on each device. Every change
   is queued in an outbox and pushed; remote changes arrive by pull, and a
   realtime "poke" tells the other phone to pull at once.

   The engine is built so it cannot wedge and cannot silently diverge:
   - One heartbeat owns everything. It starts whether or not the first
     connection succeeded, retries with backoff, and re-joins the live channel.
   - Every request has a timeout, and a cycle that never settles (a phone that
     slept mid-request) is abandoned rather than holding a lock forever.
   - The outbox entry for a record is only removed if the record didn't change
     while it was being uploaded.
   - Plants, steps, household settings and the fertilizer shelf merge FIELD BY
     FIELD: a watering on one phone and a health check on the other both
     survive. Each changed field carries its own timestamp (fieldAt).
   - A full sync reconciles both ways: anything the cloud lacks, or holds an
     older copy of, is pushed again.

   Two clocks matter and they are different things: a record's updatedAt (when
   it was edited, decides conflicts) and a row's updated_at (when it reached
   the cloud, decides what a pull has yet to see). */
"use strict";

const SYNC_BUILD = "sync-5";

const SYNC = {
  client: null, clientKey: "",
  status: "off",      // off | connecting | online | stuck | error
  statusMsg: "",
  live: false,        // the poke channel is joined: changes arrive at once
  channels: { live: null, rows: null },
  subAt: 0, resubEvery: 60000,
  heartbeat: null, lifecycle: false,
  cycle: null, cycleStartedAt: 0, lastCycleEndAt: 0, gen: 0,
  again: false, wantFull: false, wantForce: false, fullSoon: false,
  failures: 0, nextRetryAt: 0,
  lastOkAt: 0, lastFullAt: 0, lastPushAt: 0,
  lastPullAt: 0,      // kept for older callers: same as lastOkAt
  pending: 0, stuck: [],
  clockFloor: "",     // newest stamp seen from any phone
  hiddenAt: 0,
  dl: { budget: 0, got: 0 },
  reach: "",          // why the cloud can't be reached: refused | slow | gone | offline
  storedPhotos: null, // image names the cloud held at the last full sync
  log: [],            // recent errors, for the report
};

// Timings, in ms. An object so tests can shorten them.
const SYNC_T = {
  request: 20000,     // any database call
  upload: 90000,      // a photo up or down
  cycle: 150000,      // a cycle running longer than this is presumed dead
  heartbeat: 4000,
  pollLive: 20000,    // backstop while the live channel is carrying pokes
  pollQuiet: 10000,   // the only way changes arrive when it isn't
  fullEvery: 30 * 60000,
  resumeFull: 5 * 60000,
};

// Re-read this much history on every incremental pull. Phones stamp rows
// from their own clocks, so a row can land with a time just before a cursor
// the other phone already passed. Merging makes re-applying a row harmless.
const PULL_OVERLAP = 10 * 60 * 1000;

// Stores whose records merge field by field (see syncMergeRecords). Logs and
// photos are written once and never edited, so whole-record rules suffice.
const SYNC_MERGE_STORES = ["plants", "tasks", "prefs", "ferts"];

// Every store is keyed by `id` except the learned species, keyed by `key`.
// Sync used to assume `id` everywhere: a learned species was queued as
// "species:undefined", could never upload, and left that phone reporting a
// sync problem for good.
const syncKeyOf = (store, rec) => rec ? (store === "species" ? rec.key : rec.id) : undefined;

// "species" rides along: a species learned on one phone should not have to be
// learned again on the other. Settings stay out — they hold the API key.
// "prefs" carries the household's shared choices — watering days, rooms, who
// lives here. "settings" stays out: it holds the API key and the credentials
// for this connection, which belong to the device and nowhere else.
// "ferts" is the household's fertilizer shelf — owned and needed alike belong
// to both of you, same as the plants they feed.
const SYNC_STORES = ["plants", "logs", "tasks", "photos", "species", "prefs", "ferts"];
const PHOTO_BUCKET = "plant-photos";

// Paste into Supabase > SQL Editor > Run. Safe to run more than once.
//
// The editor runs this as ONE transaction, so any statement that errors rolls
// back everything before it. Realtime and storage both touch objects this role
// may not own (permissions vary by project), so they are isolated in DO blocks
// that swallow failures — a project without them still syncs, just without live
// push or photo sharing. The records table must never be the casualty.
const SYNC_SETUP_SQL = `-- Sprout sync setup — safe to re-run.
create table if not exists public.records (
  id text primary key,
  household text not null,
  store text not null,
  data jsonb not null,
  deleted boolean not null default false,
  updated_at timestamptz not null default now()
);
create index if not exists records_household_updated
  on public.records (household, updated_at);
alter table public.records enable row level security;

drop policy if exists "sprout anon access" on public.records;
create policy "sprout anon access" on public.records
  for all to anon using (true) with check (true);

grant usage on schema public to anon;
grant all on public.records to anon;

-- Live push (optional): skipped if this role cannot alter the publication.
do $$
begin
  alter publication supabase_realtime add table public.records;
exception when others then
  raise notice 'Realtime not enabled (%). Sync still works, it polls instead.', sqlerrm;
end $$;

-- Photo sharing (optional): skipped if storage is not reachable from here.
do $$
begin
  insert into storage.buckets (id, name) values ('plant-photos', 'plant-photos')
    on conflict (id) do nothing;
exception when others then
  raise notice 'Could not create the photo bucket (%).', sqlerrm;
end $$;

do $$
begin
  drop policy if exists "sprout photos all" on storage.objects;
  create policy "sprout photos all" on storage.objects
    for all to anon
    using (bucket_id = 'plant-photos')
    with check (bucket_id = 'plant-photos');
exception when others then
  raise notice 'Could not add the photo policy (%).', sqlerrm;
end $$;

select 'Sprout is ready - go back to the app and tap Connect.' as status;`;

function syncConfigured() {
  const s = state.settings.sync;
  return !!(s && s.url && s.key && s.household);
}

// ---------------------------------------------------------------------------
// Pairing: one phone sets Supabase up, the rest join by opening a link.
// The link carries url + key + household in its hash, so nothing is typed and
// nothing is sent to a server — the hash never leaves the device it opens on.
// ---------------------------------------------------------------------------
function b64urlEncode(str) {
  return btoa(unescape(encodeURIComponent(str)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  const pad = str.replace(/-/g, "+").replace(/_/g, "/");
  return decodeURIComponent(escape(atob(pad + "=".repeat((4 - pad.length % 4) % 4))));
}

function pairingLink() {
  const s = state.settings.sync;
  const payload = b64urlEncode(JSON.stringify({ u: s.url, k: s.key, h: s.household }));
  return location.origin + location.pathname + "#/pair/" + payload;
}

// Called by the router when a pairing link is opened.
async function acceptPairing(payload) {
  const { u, k, h } = JSON.parse(b64urlDecode(payload));
  if (!u || !k || !h) throw new Error("This pairing link looks incomplete.");
  state.settings.sync = { url: u, key: k, household: h, lastPullAt: "" };
  await saveSettings();
  const ok = await syncConnect(true);
  if (!ok) {
    state.settings.sync = null;
    await saveSettings();
    throw new Error(SYNC.statusMsg || "Couldn't reach the shared database.");
  }
}

// ---------------------------------------------------------------------------
// Errors, in words
// ---------------------------------------------------------------------------
const syncErrText = e => (e && e.message) || (e ? String(e) : "request was cut off");
const syncIsNetError = m => /Failed to fetch|NetworkError|Load failed|timed out|request was cut off|network connection|offline|aborted|cancell?ed|fetch failed|ERR_/i.test(String(m || ""));

// Supabase's raw errors are accurate but opaque. Translate the ones this
// setup can actually produce into the next action to take.
function syncFriendlyError(msg) {
  const m = String(msg || "");
  if (/schema cache|relation .*records.* does not exist|public\.records/i.test(m))
    return "the setup script hasn't run yet. In Supabase open SQL Editor, paste the script from the setup steps above, press Run, then tap Connect again.";
  if (/Invalid API key|JWT|apikey/i.test(m))
    return "that key wasn't accepted. Copy the anon public key from Supabase → Settings → API (not the service_role or database password).";
  if (/Bucket not found|bucket/i.test(m))
    return "the photo bucket doesn't exist yet. Re-run the setup script in Supabase → SQL Editor; it creates the bucket.";
  if (/permission denied|row-level security|violates/i.test(m))
    return "the database refused the write. Re-run the setup script — it grants the access Sprout needs.";
  if (/project is paused|is paused/i.test(m))
    return "the Supabase project is paused. Open supabase.com and press Restore on the project.";
  if (syncIsNetError(m)) {
    // "Load failed" is all a browser says for three different things. The
    // probe (syncProbe) has told them apart where it could.
    if (SYNC.reach === "refused")
      return "the Supabase project is answering but turning the app away. It is almost certainly paused, or over its free plan limit. Open supabase.com on a computer, open the project, and press Restore (or clear the usage warning). Nothing is lost: everything waiting here uploads once it is back.";
    if (SYNC.reach === "slow")
      return "the database is there but slow to answer right now. Nothing is lost; it keeps retrying on its own and usually clears within a minute or two.";
    if (SYNC.reach === "gone")
      return "this phone can't reach the project's address at all, though it is online. Turn off any VPN or content blocker for this app and try again. If the project was deleted in Supabase, the garden needs a new one.";
    if (SYNC.reach === "offline")
      return "this phone is offline. Changes are kept here and upload when it reconnects.";
    // Once this phone has synced before, the address is known good: this is
    // the connection, not the setup.
    const s = state.settings.sync;
    return (s && s.lastPullAt) || SYNC.lastOkAt
      ? "no answer from the shared database just now. It keeps retrying on its own."
      : "couldn't reach that URL. Check the Project URL from Supabase → Settings → API, and that you're online.";
  }
  return m;
}

function syncLogError(where, msg) {
  const last = SYNC.log[SYNC.log.length - 1];
  if (last && last.where === where && last.msg === msg) { last.n = (last.n || 1) + 1; last.at = new Date().toISOString(); }
  else SYNC.log.push({ at: new Date().toISOString(), where, msg });
  if (SYNC.log.length > 12) SYNC.log.splice(0, SYNC.log.length - 12);
  dbPut("settings", { key: "syncLog", value: SYNC.log }).catch(() => {});
}

/* Why can't we get through? A paused or over-quota Supabase project still
   answers, but without the headers a browser needs to let the app read the
   reply — so the app sees the same "Load failed" as having no signal. A
   no-cors request can't read a reply either, but it does succeed or fail:
   it succeeds if the server answered at all. */
async function syncProbe() {
  if (!navigator.onLine) return (SYNC.reach = "offline");
  const s = state.settings.sync;
  try {
    await syncDeadline(fetch(s.url + "/rest/v1/?probe=" + Date.now(), { mode: "no-cors", cache: "no-store" }), 8000, "probing");
  } catch { return (SYNC.reach = "gone"); }
  /* The server is there. Before calling the project paused, ask it the
     smallest real question. If that works, the project is fine and it was the
     big read that failed — a slow connection, or a database still waking. */
  try {
    const { error } = await syncDeadline(SYNC.client.from("records").select("id").limit(1), 12000, "probing");
    if (!error) SYNC.reach = "slow";
    else SYNC.reach = syncIsNetError(error.message) ? "refused" : "";
  } catch { SYNC.reach = "refused"; }
  return SYNC.reach;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
function syncStatusText() {
  const n = SYNC.stuck.length;
  switch (SYNC.status) {
    case "online": return SYNC.live
      ? "🟢 In sync — changes arrive live"
      : `🟢 In sync — checking every ${Math.round(SYNC_T.pollQuiet / 1000)}s`;
    case "connecting": return "🟡 Connecting…";
    // The reason is listed per change in the detail below the status line.
    case "stuck": return `🟠 In sync, except ${n} change${n === 1 ? "" : "s"} that can't upload yet`;
    case "error": return "🔴 Can't reach the shared database — " + syncFriendlyError(SYNC.statusMsg);
    default: return "⚪ Sync is off";
  }
}

const syncAgo = t => {
  if (!t) return "not yet";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 5 ? "just now" : s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

function syncDetailHTML() {
  if (!syncConfigured()) return "";
  const line = (k, v) => `<div class="sync-line"><span>${k}</span><b>${v}</b></div>`;
  return line("Last synced", syncAgo(SYNC.lastOkAt)) +
    line("Waiting to upload", String(SYNC.pending)) +
    line("Live updates", SYNC.live ? "on" : "off — checking instead") +
    syncStuckGroups().map(g => `<div class="sync-stuck">⚠️ ${esc(g.label)}${g.n > 1 ? ` ×${g.n}` : ""} — ${esc(syncFriendlyError(g.reason))}</div>`).join("");
}

// One line per kind of problem, not one per change: 148 identical lines say
// nothing a count doesn't.
function syncStuckGroups() {
  const groups = new Map();
  for (const s of SYNC.stuck) {
    const k = s.label + "|" + s.reason;
    if (!groups.has(k)) groups.set(k, { label: s.label, reason: s.reason, n: 0 });
    groups.get(k).n++;
  }
  return [...groups.values()];
}

function syncRefreshDetail() {
  const st = document.getElementById("syncStatus");
  if (st) st.textContent = syncStatusText();
  const el = document.getElementById("syncDetail");
  if (el) el.innerHTML = syncDetailHTML();
}

function syncSetStatus(status, msg = "") {
  SYNC.status = status;
  SYNC.statusMsg = msg;
  syncRefreshDetail();
}

/* Everything someone would need to tell why two phones disagree, and nothing
   that opens the garden: no URL, no key, and only the tail of the household
   code. Meant to be pasted into a message. */
async function syncReport() {
  const s = state.settings.sync || {};
  const out = [];
  out.push(`Sprout sync report — ${new Date().toISOString()}`);
  out.push(`Build ${SYNC_BUILD} · app shell ${state.swVersion || "?"} · phone of ${state.settings.activeUser}`);
  out.push(`Status: ${syncStatusText()}`);
  out.push(`Live channel: ${SYNC.live ? "joined" : "not joined"} · online: ${navigator.onLine} · probe: ${SYNC.reach || "n/a"}`);
  out.push(`Last synced ${syncAgo(SYNC.lastOkAt)} · last full sync ${syncAgo(SYNC.lastFullAt)} · last upload ${syncAgo(SYNC.lastPushAt)}`);
  out.push(`Garden code ends …${String(s.household || "").slice(-4)} · cursor ${s.lastPullAt || "none"}`);
  try {
    const outbox = await dbAll("outbox");
    out.push(`Waiting to upload: ${outbox.length}`);
    for (const it of outbox.filter(x => x.tries > 0).slice(0, 8))
      out.push(`  stuck: ${it.store} (${it.op}, ${it.tries} tries) — ${it.lastError || "?"}`);
    const counts = [];
    for (const store of SYNC_STORES) {
      const all = await dbAll(store);
      counts.push(`${store} ${all.length}${store === "photos" ? ` (${all.filter(p => !p.blob).length} without image)` : ""}`);
    }
    out.push(`On this phone: ${counts.join(", ")}`);
  } catch (e) { out.push(`Could not read the local database: ${syncErrText(e)}`); }
  out.push(SYNC.log.length ? "Recent errors:" : "Recent errors: none");
  for (const l of SYNC.log) out.push(`  ${l.at} [${l.where}]${l.n ? " ×" + l.n : ""} ${l.msg}`);
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Time: stamps that only move forward, across phones
// ---------------------------------------------------------------------------
/* Two phones keep their own clocks. A stamp is "now", but never older than
   the record it replaces and never older than the newest stamp this phone
   has seen from anyone — so an edit made after seeing the other phone's
   change is always the later one, even if this phone's clock runs behind. */
function syncNoteStamp(at) {
  if (at && at > SYNC.clockFloor) SYNC.clockFloor = at;
}
function syncStamp(prevAt = "") {
  let t = Date.now();
  const floor = Math.max(Date.parse(prevAt) || 0, Date.parse(SYNC.clockFloor) || 0);
  if (floor >= t) t = floor + 1;
  const at = new Date(t).toISOString();
  SYNC.clockFloor = at > SYNC.clockFloor ? at : SYNC.clockFloor;
  return at;
}

// ---------------------------------------------------------------------------
// Field-level merge
// ---------------------------------------------------------------------------
// Key order must not make two equal values look different.
function syncCanon(v) {
  if (v === undefined) return "";
  return JSON.stringify(v, (k, val) => (val && typeof val === "object" && !Array.isArray(val))
    ? Object.keys(val).sort().reduce((o, key) => { o[key] = val[key]; return o; }, {})
    : val);
}
const SYNC_META = new Set(["id", "updatedAt", "fieldAt"]);
function syncCanonRec(rec) {
  const { updatedAt, ...rest } = rec || {};
  return syncCanon(rest);
}

/* Two copies of one record, each possibly holding changes the other lacks.
   Every field goes to whichever copy changed it last (its fieldAt stamp);
   fields neither has stamped fall back to the newer record as a whole, which
   is the old last-write-wins rule. A field absent from the winning copy is a
   deletion. Deterministic, so both phones arrive at the same record. */
function syncMergeRecords(local, remote) {
  const la = local.fieldAt || {}, ra = remote.fieldAt || {};
  const lu = local.updatedAt || "", ru = remote.updatedAt || "";
  const remoteNewer = ru > lu || (ru === lu && syncCanon(remote) > syncCanon(local));
  const out = { id: local.id }, fa = {};
  const keys = new Set([...Object.keys(local), ...Object.keys(remote), ...Object.keys(la), ...Object.keys(ra)]);
  for (const k of keys) {
    if (SYNC_META.has(k)) continue;
    const lt = la[k] || "", rt = ra[k] || "";
    const fromRemote = rt > lt || (rt === lt && remoteNewer);
    const src = fromRemote ? remote : local;
    if (src[k] !== undefined) out[k] = src[k];
    const t = fromRemote ? rt : lt;
    if (t) fa[k] = t;
  }
  out.updatedAt = ru > lu ? ru : lu;
  if (Object.keys(fa).length) out.fieldAt = fa;
  return out;
}

// ---------------------------------------------------------------------------
// Requests that cannot hang
// ---------------------------------------------------------------------------
/* A phone that sleeps mid-request can leave a fetch that neither resolves
   nor rejects. Nothing here waits on the network without a limit. */
function syncFetch(input, init = {}) {
  const url = typeof input === "string" ? input : (input && input.url) || "";
  const ms = /\/storage\/v1\//.test(url) ? SYNC_T.upload : SYNC_T.request;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  if (init.signal) {
    if (init.signal.aborted) ctl.abort();
    else init.signal.addEventListener("abort", () => ctl.abort(), { once: true });
  }
  return fetch(input, { ...init, signal: ctl.signal })
    .catch(e => { throw (!e || e.name === "AbortError") ? new Error("timed out waiting for the database") : e; })
    .finally(() => clearTimeout(timer));
}

function syncDeadline(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out " + what)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Outbox: every local mutation is queued here, then pushed
// ---------------------------------------------------------------------------
async function syncQueue(store, recordId, op = "put") {
  if (recordId === undefined || recordId === null || recordId === "") return;
  await dbPut("outbox", { id: store + ":" + recordId, store, recordId, op, at: new Date().toISOString() });
}
async function queuePush(store, recordId) {
  if (!syncConfigured()) return;
  await syncQueue(store, recordId, "put");
  scheduleFlush();
}
async function queueDelete(store, recordId) {
  if (!syncConfigured()) return;
  await syncQueue(store, recordId, "delete");
  scheduleFlush();
}

let flushTimer = null;
function scheduleFlush() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => { syncCycle().catch(() => {}); }, 300);
}

// Entries no push can ever satisfy — left behind by the species key bug.
async function syncCleanOutbox() {
  for (const it of await dbAll("outbox")) {
    const bad = !it || !it.store || !SYNC_STORES.includes(it.store) ||
      it.recordId === undefined || it.recordId === null || it.recordId === "" || /:undefined$|:null$/.test(String(it.id));
    if (bad) { await dbDel("outbox", it.id).catch(() => {}); continue; }
    // Try counts run up by an unreachable database say nothing about the
    // change itself; start those over so they upload the moment it's back.
    if ((it.tries || it.nextTryAt) && syncIsNetError(it.lastError)) {
      delete it.tries; delete it.nextTryAt; delete it.netFails;
      await dbPut("outbox", it).catch(() => {});
    }
  }
}

function cloudId(store, recId) {
  return state.settings.sync.household + ":" + store + ":" + recId;
}

async function syncPushRecord(store, rec) {
  const s = state.settings.sync;
  const recId = syncKeyOf(store, rec);
  let data = rec;
  if (store === "photos") {
    const { blob, ...meta } = rec;
    data = meta;
    // Skip the upload when the cloud is known to hold this image already.
    const inCloud = rec.blobUp || (SYNC.storedPhotos && SYNC.storedPhotos.has(rec.id + ".jpg"));
    if (blob && inCloud) data = { ...meta, blobUp: true };
    if (blob && !inCloud) {
      /* An image this phone can no longer read can never upload — iOS can
         lose the file behind a stored photo. Retrying forever would report a
         sync problem forever; let the record go without it instead, and a
         later pull fetches the image back if the cloud has it. */
      let readable = true;
      try { await blob.slice(0, 1).arrayBuffer(); } catch { readable = false; }
      if (!readable) {
        delete rec.blob;
        await dbPut("photos", rec);
        syncLogError("photo", "image unreadable on this phone, record kept without it");
      } else {
        const up = await SYNC.client.storage.from(PHOTO_BUCKET)
          .upload(s.household + "/" + rec.id + ".jpg", blob, { upsert: true, contentType: "image/jpeg" });
        if (up.error) throw new Error("photo upload: " + up.error.message);
        // Remembered, so a later edit to the record doesn't send the image again.
        rec.blobUp = true;
        data = { ...meta, blobUp: true };
        if (SYNC.storedPhotos) SYNC.storedPhotos.add(rec.id + ".jpg");
        await dbPut("photos", rec);
      }
    }
  }
  /* updated_at is when the row REACHED the cloud, not when the record was
     edited — the record's own updatedAt (inside data) decides conflicts. The
     other phone pulls "everything since my last pull" by this column, so it
     has to move forward with arrival. */
  const { error } = await SYNC.client.from("records").upsert({
    id: cloudId(store, recId),
    household: s.household,
    store,
    data,
    deleted: false,
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(error.message);
}

async function syncPushDelete(store, recId) {
  const s = state.settings.sync;
  if (store === "photos") {
    await SYNC.client.storage.from(PHOTO_BUCKET)
      .remove([s.household + "/" + recId + ".jpg"]).catch(() => {});
  }
  const data = store === "species" ? { key: recId } : { id: recId };
  const { error } = await SYNC.client.from("records").upsert({
    id: cloudId(store, recId),
    household: s.household,
    store,
    data,
    deleted: true,
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(error.message);
}

async function syncPushItem(it) {
  if (it.op === "delete") return syncPushDelete(it.store, it.recordId);
  const rec = await dbGet(it.store, it.recordId);
  if (rec) await syncPushRecord(it.store, rec);
}

/* Push what's waiting. Returns how many went, and which failed for a reason
   that looks like the network (the caller decides what that means once it
   knows whether the pull got through).

   - A failed entry stays queued and the rest carry on.
   - An entry is removed only if it's the same entry that was pushed: a record
     edited again while its upload was in flight has a newer entry, and
     deleting that one would strand the newer edit on this phone.
   - Two network failures in a row end the pass: with no connection, walking
     the whole queue would just be one timeout after another. */
async function syncPushAll(force) {
  let pushed = 0, netRun = 0, aborted = false;
  const failedNet = [], tried = new Set();
  for (let pass = 0; pass < 3 && !aborted; pass++) {
    const items = (await dbAll("outbox"))
      .filter(it => it && it.id && !tried.has(it.id + "@" + it.at))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
    let any = false;
    for (const it of items) {
      if (!force && it.nextTryAt && it.nextTryAt > Date.now()) continue;
      tried.add(it.id + "@" + it.at);
      any = true;
      try {
        await syncDeadline(syncPushItem(it), (it.store === "photos" ? SYNC_T.upload : SYNC_T.request) + 5000, "uploading a change");
        const cur = await dbGet("outbox", it.id);
        if (cur && cur.at === it.at && cur.op === it.op) await dbDel("outbox", it.id);
        pushed++; netRun = 0;
      } catch (e) {
        const msg = syncErrText(e);
        const net = syncIsNetError(msg);
        const cur = await dbGet("outbox", it.id).catch(() => null);
        if (cur && cur.at === it.at) {
          cur.lastError = msg;
          if (net) { cur.netFails = (cur.netFails || 0) + 1; failedNet.push(cur.id); }
          else {
            cur.tries = (cur.tries || 0) + 1;
            cur.nextTryAt = Date.now() + Math.min(30 * 60000, 15000 * 2 ** Math.min(cur.tries - 1, 8));
            syncLogError("upload " + it.store, msg);
          }
          await dbPut("outbox", cur).catch(() => {});
        }
        if (net && ++netRun >= 2) { aborted = true; break; }
      }
    }
    if (!any) break;
  }
  return { pushed, failedNet, aborted };
}

// ---------------------------------------------------------------------------
// Applying remote rows to the local database
// ---------------------------------------------------------------------------
let remoteRenderTimer = null;
function scheduleRemoteRender() {
  clearTimeout(remoteRenderTimer);
  remoteRenderTimer = setTimeout(() => {
    const h = location.hash;
    if (h.startsWith("#/add") || h.startsWith("#/edit")) return; // don't clobber forms
    render();
  }, 400);
}

async function downloadPhotoBlob(recId) {
  // A phone joining a big garden shouldn't hold one cycle open for every
  // photo; the rest come on the next full sync.
  if (SYNC.dl.budget <= 0) { SYNC.dl.skipped = true; return null; }
  SYNC.dl.budget--;
  const s = state.settings.sync;
  try {
    const dl = await SYNC.client.storage.from(PHOTO_BUCKET)
      .download(s.household + "/" + recId + ".jpg");
    if (!dl.error && dl.data) { SYNC.dl.got++; return dl.data; }
    return null;
  } catch { return null; }
}

// Returns true when the local database changed.
async function applyRemoteRow(row) {
  if (!row || !row.data || !SYNC_STORES.includes(row.store)) return false;
  const store = row.store;
  const recId = syncKeyOf(store, row.data);
  if (recId === undefined || recId === null || recId === "") return false;
  syncNoteStamp(row.data.updatedAt);

  if (row.deleted) {
    const existing = await dbGet(store, recId);
    if (!existing) return false;
    await dbDel(store, recId);
    if (store === "species") await loadLearnedSpecies();
    scheduleRemoteRender();
    return true;
  }

  const local = await dbGet(store, recId);

  if (local && SYNC_MERGE_STORES.includes(store)) {
    const merged = syncMergeRecords(local, row.data);
    const canon = syncCanonRec(merged);
    const changedHere = canon !== syncCanonRec(local);
    const aheadOfCloud = canon !== syncCanonRec(row.data);
    // A true blend of both copies is a new version: stamp it past both.
    if (changedHere && aheadOfCloud) merged.updatedAt = syncStamp(merged.updatedAt);
    if (changedHere) await dbPut(store, merged);
    // The cloud is behind what this phone now holds — send it (back).
    if (aheadOfCloud) { await syncQueue(store, recId); SYNC.requeued = true; }
    if (!changedHere) return false;
    // Household preferences are the one synced store that also lives in
    // memory: the running app has to pick the change up too.
    if (store === "prefs" && recId === PREFS_ID) await adoptRemotePrefs(merged);
    scheduleRemoteRender();
    return true;
  }

  const incomingAt = row.data.updatedAt || row.updated_at || "";
  if (local && (local.updatedAt || "") >= incomingAt) {
    // Ours is the same or newer. A photo whose image never downloaded is
    // still worth another try: the upload may have landed after the record.
    if (store === "photos" && !local.blob) {
      const blob = await downloadPhotoBlob(recId);
      if (blob) { local.blob = blob; local.blobUp = true; await dbPut("photos", local); scheduleRemoteRender(); return true; }
    }
    return false;
  }

  const rec = Object.assign({}, row.data);
  if (store === "photos") {
    const blob = (local && local.blob) || await downloadPhotoBlob(recId);
    if (blob) { rec.blob = blob; rec.blobUp = true; } else { delete rec.blob; delete rec.blobUp; }
  }
  await dbPut(store, rec);
  if (store === "species") await loadLearnedSpecies();
  if (store === "prefs" && recId === PREFS_ID) await adoptRemotePrefs(rec);
  scheduleRemoteRender();
  return true;
}

// ---------------------------------------------------------------------------
// Pull, and the two-way reconcile that rides a full pull
// ---------------------------------------------------------------------------
async function syncPullRows(full) {
  const s = state.settings.sync;
  let since = "";
  if (!full && s.lastPullAt) {
    const t = Date.parse(s.lastPullAt);
    since = isNaN(t) ? s.lastPullAt : new Date(t - PULL_OVERLAP).toISOString();
  }
  let newest = s.lastPullAt || "";
  const seen = full ? new Map() : null;
  let rows = 0, changed = 0, inclusive = false, lastIds = new Set();
  /* A full sync used to download every record in the garden, every time the
     app opened: thousands of rows, most of them already here. On a slow
     connection or a database just waking up that read timed out, and sync
     reported it couldn't reach the database at all. It now reads a manifest —
     each row's id and edit stamp, a fraction of the size — and then fetches
     only the rows this phone lacks or holds a different version of. */
  const PAGE = full ? 1000 : 500;
  const need = [];
  for (;;) {
    let q = SYNC.client.from("records")
      .select(full ? "id,store,deleted,updated_at,at:data->>updatedAt" : "*")
      .eq("household", s.household)
      .order("updated_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(PAGE);
    // Later pages re-include the boundary instant: rows sharing the last
    // row's timestamp must not fall between two pages.
    if (since) q = inclusive ? q.gte("updated_at", since) : q.gt("updated_at", since);
    const { data, error } = await syncDeadline(q, SYNC_T.request + 5000, "reading changes");
    if (error) throw new Error(error.message);
    if (!data || !data.length) break;
    const fresh = data.filter(r => !lastIds.has(r.id));
    for (const row of fresh) {
      rows++;
      if (seen) {
        const prefix = s.household + ":" + row.store + ":";
        const recId = String(row.id).startsWith(prefix) ? String(row.id).slice(prefix.length) : "";
        seen.set(row.store + ":" + recId, { at: row.at || "", deleted: !!row.deleted });
        if (!recId || !SYNC_STORES.includes(row.store)) continue;
        syncNoteStamp(row.at);
        const local = await dbGet(row.store, recId).catch(() => null);
        if (row.deleted ? !!local
          : (!local || (local.updatedAt || "") !== (row.at || "") || (row.store === "photos" && !local.blob))) need.push(row.id);
        continue;
      }
      // One row we can't apply must not stop the rest.
      try { if (await applyRemoteRow(row)) changed++; }
      catch (e) { syncLogError("apply " + row.store, syncErrText(e)); }
    }
    const last = data[data.length - 1].updated_at;
    if (Date.parse(last) > (Date.parse(newest) || 0)) newest = last;
    if (data.length < PAGE) break;
    // A page of nothing new at an inclusive boundary: step past that instant.
    inclusive = !(inclusive && !fresh.length && last === since);
    since = last;
    lastIds = new Set(data.map(r => r.id));
  }
  // The rows the manifest says differ, in full, a batch at a time.
  for (let i = 0; i < need.length; i += 60) {
    const { data, error } = await syncDeadline(
      SYNC.client.from("records").select("*").in("id", need.slice(i, i + 60)),
      SYNC_T.request + 5000, "reading changes");
    if (error) throw new Error(error.message);
    for (const row of data || []) {
      try { if (await applyRemoteRow(row)) changed++; }
      catch (e) { syncLogError("apply " + row.store, syncErrText(e)); }
    }
  }
  let queued = 0;
  if (seen) queued = await syncReconcile(seen);
  if (newest !== (s.lastPullAt || "") || (SYNC.clockFloor && SYNC.clockFloor !== s.clockFloor)) {
    s.lastPullAt = newest;
    s.clockFloor = SYNC.clockFloor;
    await saveSettings();
  }
  return { rows, changed, queued };
}

/* The other half of a full sync. The pull brought down everything the cloud
   has; this sends up everything it lacks. A record the cloud has never seen,
   or holds an older copy of, is queued again — so a change that was lost on
   the way up, for any reason, is found the next time the phones compare. */
async function syncReconcile(seen) {
  let queued = 0;
  const waiting = new Set((await dbAll("outbox")).map(it => it.id));
  const queue = async (store, id, at) => {
    if (waiting.has(store + ":" + id)) return;
    await dbPut("outbox", { id: store + ":" + id, store, recordId: id, op: "put", at: at || new Date().toISOString() });
    queued++;
  };
  // Which images the cloud actually holds, so photos aren't re-sent on faith.
  let stored = null;
  try {
    const s = state.settings.sync, names = new Set();
    for (let offset = 0; ; offset += 1000) {
      const res = await syncDeadline(SYNC.client.storage.from(PHOTO_BUCKET).list(s.household, { limit: 1000, offset }), SYNC_T.request + 5000, "listing photos");
      if (res.error) throw new Error(res.error.message);
      for (const f of res.data || []) names.add(f.name);
      if (!res.data || res.data.length < 1000) break;
    }
    stored = SYNC.storedPhotos = names;
  } catch (e) { syncLogError("photo list", syncErrText(e)); }

  for (const store of SYNC_STORES) {
    for (const rec of await dbAll(store)) {
      const id = syncKeyOf(store, rec);
      if (id === undefined || id === null || id === "") continue;
      if (!rec.updatedAt) { rec.updatedAt = rec.createdAt || rec.learnedAt || new Date().toISOString(); await dbPut(store, rec); }
      const cloud = seen.get(store + ":" + id);
      if (!cloud || (!cloud.deleted && rec.updatedAt > cloud.at)) { await queue(store, id, rec.updatedAt); continue; }
      // An image this phone has and the cloud doesn't: send it. (No flag is
      // written for the ones already there — rewriting every stored photo to
      // note that would cost far more than the list it came from.)
      if (store === "photos" && rec.blob && stored && !stored.has(rec.id + ".jpg")) {
        if (rec.blobUp) { delete rec.blobUp; await dbPut("photos", rec); }
        await queue(store, id, rec.updatedAt);
      }
    }
  }
  return queued;
}

// ---------------------------------------------------------------------------
// The cycle: push, pull, push what the pull turned up
// ---------------------------------------------------------------------------
const SYNC_LABELS = { plants: "A plant update", logs: "A care log entry", tasks: "A checklist step", photos: "A photo", species: "A learned species", prefs: "Household settings", ferts: "A fertilizer" };

async function syncRunCycle({ full, force, gen }) {
  SYNC.dl = { budget: 40, got: 0, skipped: false };
  SYNC.requeued = false;
  const p1 = await syncPushAll(force);
  let pullErr = "", pulled = { rows: 0, changed: 0, queued: 0 };
  try { pulled = await syncPullRows(full); }
  catch (e) { pullErr = syncErrText(e); }
  let p2 = { pushed: 0, failedNet: [] };
  if (!pullErr && (pulled.queued || SYNC.requeued || p1.aborted)) p2 = await syncPushAll(force);
  if (gen !== SYNC.gen) return { reached: !pullErr, stale: true };

  const now = Date.now();
  if (!pullErr) {
    /* The database answered, so an upload that "couldn't connect" is not a
       connection problem — it's that upload. Count it against the entry. */
    for (const id of new Set([...p1.failedNet, ...p2.failedNet])) {
      const it = await dbGet("outbox", id).catch(() => null);
      // Once is a blip; twice with the database answering is this upload.
      if (!it || (it.netFails || 0) < 2) continue;
      it.tries = (it.tries || 0) + 1;
      it.nextTryAt = now + Math.min(30 * 60000, 15000 * 2 ** Math.min(it.tries - 1, 8));
      await dbPut("outbox", it).catch(() => {});
    }
  }
  const outbox = await dbAll("outbox").catch(() => []);
  SYNC.pending = outbox.length;
  // While the database can't be reached nothing is "stuck" — it's all just
  // waiting, and the status line already says why.
  SYNC.stuck = (pullErr ? [] : outbox.filter(it => it.tries > 0))
    .map(it => ({ label: SYNC_LABELS[it.store] || "A change", reason: it.lastError || "", store: it.store }));
  const pushed = p1.pushed + p2.pushed;
  if (pushed) { SYNC.lastPushAt = now; syncPoke(); }
  if (pullErr) {
    SYNC.failures++;
    SYNC.nextRetryAt = now + Math.min(60000, 4000 * 2 ** Math.min(SYNC.failures - 1, 5));
    syncLogError("pull", pullErr);
    if (syncIsNetError(pullErr)) {
      const reach = await syncProbe();
      if (gen !== SYNC.gen) return { reached: false, stale: true };
      syncLogError("probe", reach);
    } else SYNC.reach = "";
    syncSetStatus("error", pullErr);
  } else {
    SYNC.failures = 0; SYNC.nextRetryAt = 0; SYNC.reach = "";
    SYNC.lastOkAt = SYNC.lastPullAt = now;
    if (full) SYNC.lastFullAt = now;
    // Photos left for next time, and this time made progress: go again soon.
    if (SYNC.dl.skipped && SYNC.dl.got) SYNC.fullSoon = true;
    syncSetStatus(SYNC.stuck.length ? "stuck" : "online", SYNC.stuck.length ? SYNC.stuck[0].reason : "");
  }
  return { reached: !pullErr, error: pullErr, pushed, changed: pulled.changed, stuck: SYNC.stuck.length, pending: SYNC.pending };
}

/* One cycle at a time. A second request while one is running asks it to run
   again afterwards and waits on the same result — unless the running one has
   outlived the watchdog, in which case it is presumed dead (its request hung
   in a sleeping phone) and a new generation starts; whatever the old one
   eventually says is ignored. */
function syncCycle(opts = {}) {
  if (!SYNC.client || !syncConfigured()) return Promise.resolve({ reached: false, skipped: true });
  const now = Date.now();
  if (SYNC.cycle && now - SYNC.cycleStartedAt < SYNC_T.cycle) {
    SYNC.again = true;
    if (opts.full) SYNC.wantFull = true;
    if (opts.force) SYNC.wantForce = true;
    return SYNC.cycle;
  }
  const gen = ++SYNC.gen;
  SYNC.cycleStartedAt = now;
  const full = !!(opts.full || SYNC.wantFull), force = !!(opts.force || SYNC.wantForce);
  SYNC.wantFull = SYNC.wantForce = SYNC.again = false;
  const run = syncRunCycle({ full, force, gen })
    .catch(e => {
      const msg = syncErrText(e);
      if (gen === SYNC.gen) { syncLogError("cycle", msg); syncSetStatus("error", msg); SYNC.failures++; SYNC.nextRetryAt = Date.now() + 8000; }
      return { reached: false, error: msg };
    })
    .then(res => {
      if (gen === SYNC.gen) {
        SYNC.cycle = null;
        SYNC.lastCycleEndAt = Date.now();
        if (SYNC.again || SYNC.wantFull) setTimeout(() => { syncCycle().catch(() => {}); }, 60);
      }
      return res;
    });
  SYNC.cycle = run;
  return run;
}

/* "Sync now": everything, both ways, ignoring retry timers — and an answer in
   words. Never waits longer than a minute on a phone with no signal. */
async function syncNow() {
  if (!syncConfigured()) return { ok: false, message: "Sync is off" };
  if (!SYNC.client) await syncConnectQuiet();
  if (!SYNC.client) return { ok: false, message: "Sync couldn't start — " + syncFriendlyError(SYNC.statusMsg) };
  if (!SYNC.live) syncSubscribe();
  SYNC.failures = 0; SYNC.nextRetryAt = 0;
  let res;
  try {
    // Let a cycle already in flight finish, then run the real one.
    if (SYNC.cycle) await syncDeadline(SYNC.cycle, 30000, "finishing the sync in progress").catch(() => { SYNC.gen++; SYNC.cycle = null; });
    res = await syncDeadline(syncCycle({ full: true, force: true }), 60000, "syncing");
  } catch (e) { res = { reached: false, error: syncErrText(e) }; }
  if (!res.reached) return { ok: false, message: "Can't reach the shared database — " + syncFriendlyError(res.error || SYNC.statusMsg) };
  if (res.stuck) return { ok: true, message: `Synced ✓ — ${res.stuck} change${res.stuck === 1 ? "" : "s"} still can't upload (see below)` };
  return { ok: true, message: "Up to date ✓" };
}

// ---------------------------------------------------------------------------
// Live: a poke channel, plus row events where the project publishes them
// ---------------------------------------------------------------------------
/* Supabase can stream table changes, but only if the table was added to the
   realtime publication — a step the setup script can't always perform, which
   left gardens silently polling. A broadcast needs no database setup at all:
   after uploading, a phone says "changed" on the garden's channel, and the
   other phone pulls. Row events still ride along where they're available. */
let pokeTimer = null;
function syncSubscribe() {
  if (!SYNC.client || !syncConfigured()) return;
  const s = state.settings.sync;
  for (const k of ["live", "rows"]) {
    if (SYNC.channels[k]) { try { SYNC.client.removeChannel(SYNC.channels[k]); } catch { /* already gone */ } SYNC.channels[k] = null; }
  }
  SYNC.live = false;
  SYNC.subAt = Date.now();
  try {
    SYNC.channels.live = SYNC.client.channel("sprout-live-" + s.household, { config: { broadcast: { self: false } } })
      .on("broadcast", { event: "changed" }, () => {
        clearTimeout(pokeTimer);
        pokeTimer = setTimeout(() => { syncCycle().catch(() => {}); }, 120);
      })
      .subscribe(status => {
        const was = SYNC.live;
        SYNC.live = status === "SUBSCRIBED";
        if (SYNC.live) SYNC.resubEvery = 60000;
        // (Re)joined after a gap: whatever was said while we were away, we
        // didn't hear. Catch up now rather than at the next poll.
        if (SYNC.live && !was) syncCycle().catch(() => {});
        syncRefreshDetail();
      });
  } catch { SYNC.live = false; }
  try {
    SYNC.channels.rows = SYNC.client.channel("sprout-" + s.household)
      .on("postgres_changes",
        { event: "*", schema: "public", table: "records", filter: "household=eq." + s.household },
        payload => {
          applyRemoteRow(payload.new)
            .then(() => { if (SYNC.requeued && !SYNC.cycle) scheduleFlush(); })
            .catch(() => {});
        })
      .subscribe();
  } catch { /* row events unavailable; pokes and polling cover it */ }
}

function syncPoke() {
  const ch = SYNC.channels.live;
  if (!ch) return;
  try { Promise.resolve(ch.send({ type: "broadcast", event: "changed", payload: { t: Date.now() } })).catch(() => {}); }
  catch { /* the poll on the other phone covers a poke that didn't go */ }
}

// ---------------------------------------------------------------------------
// Heartbeat and lifecycle: the engine keeps itself alive
// ---------------------------------------------------------------------------
function syncTick() {
  if (!syncConfigured()) { syncTeardown(); return; }
  if (document.hidden) return;
  syncRefreshDetail();
  const now = Date.now();
  if (SYNC.cycle) { if (now - SYNC.cycleStartedAt > SYNC_T.cycle) syncCycle().catch(() => {}); return; }
  if (!SYNC.live && now - SYNC.subAt > SYNC.resubEvery) {
    SYNC.resubEvery = Math.min(5 * 60000, SYNC.resubEvery * 2);
    syncSubscribe();
  }
  if (SYNC.failures && now < SYNC.nextRetryAt) return;
  const idle = now - SYNC.lastCycleEndAt;
  const fullDue = SYNC.fullSoon || now - SYNC.lastFullAt > SYNC_T.fullEvery;
  if (SYNC.failures || idle >= (SYNC.live ? SYNC_T.pollLive : SYNC_T.pollQuiet) || (fullDue && idle > 3000)) {
    if (fullDue) SYNC.fullSoon = false;
    syncCycle({ full: fullDue }).catch(() => {});
  }
}

function syncInstallLifecycle() {
  if (SYNC.lifecycle) return;
  SYNC.lifecycle = true;
  /* Coming back to the app is when sync matters most and when it is most
     likely to be broken: the socket was dropped in the background, and a
     request that was in flight when the phone slept may never settle. So on
     the way back in, abandon any cycle left over, sync, and rejoin. */
  const wake = () => {
    if (!syncConfigured()) return;
    if (!SYNC.client) { syncConnectQuiet(); return; }
    const away = SYNC.hiddenAt ? Date.now() - SYNC.hiddenAt : 0;
    SYNC.hiddenAt = 0;
    SYNC.failures = 0; SYNC.nextRetryAt = 0;
    if (SYNC.cycle && (away > 3000 || Date.now() - SYNC.cycleStartedAt > 30000)) { SYNC.gen++; SYNC.cycle = null; }
    syncCycle({ full: away > SYNC_T.resumeFull }).catch(() => {});
    setTimeout(() => { if (syncConfigured() && SYNC.client && !SYNC.live) syncSubscribe(); }, 5000);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") wake();
    else { SYNC.hiddenAt = Date.now(); syncCycle().catch(() => {}); } // last chance to get edits out
  });
  window.addEventListener("pageshow", e => { if (e.persisted) wake(); });
  window.addEventListener("online", wake);
}

function syncEnsureClient() {
  const s = state.settings.sync;
  const key = s.url + "|" + s.key;
  if (SYNC.client && SYNC.clientKey === key) return;
  syncDropChannels();
  SYNC.client = window.supabase.createClient(s.url, s.key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: syncFetch },
  });
  SYNC.clientKey = key;
}

function syncDropChannels() {
  for (const k of ["live", "rows"]) {
    if (SYNC.channels[k] && SYNC.client) { try { SYNC.client.removeChannel(SYNC.channels[k]); } catch { /* gone */ } }
    SYNC.channels[k] = null;
  }
  SYNC.live = false;
}

function syncTeardown() {
  clearInterval(SYNC.heartbeat);
  SYNC.heartbeat = null;
  syncDropChannels();
  SYNC.client = null; SYNC.clientKey = "";
  SYNC.gen++; SYNC.cycle = null;
  SYNC.pending = 0; SYNC.stuck = [];
  SYNC.failures = 0; SYNC.lastOkAt = SYNC.lastFullAt = SYNC.lastCycleEndAt = 0;
}

// Give every not-yet-synced local record a timestamp and queue it for upload.
async function syncSeedLocal() {
  for (const store of SYNC_STORES) {
    for (const rec of await dbAll(store)) {
      const id = syncKeyOf(store, rec);
      if (id === undefined || id === null || id === "") continue;
      if (!rec.updatedAt) {
        rec.updatedAt = rec.createdAt || rec.learnedAt || new Date().toISOString();
        await dbPut(store, rec);
      }
      await dbPut("outbox", { id: store + ":" + id, store, recordId: id, op: "put", at: rec.updatedAt });
    }
  }
}

/* Start the engine. The heartbeat, the lifecycle hooks and the live channel
   are set up BEFORE the first trip to the cloud and regardless of how it
   goes: this used to start them only after a successful first connection,
   so an app opened in a moment of bad signal went the whole session without
   polling or live updates. Returns whether the cloud was reached. */
async function syncConnect(seed = false) {
  if (!syncConfigured()) return false;
  if (!window.supabase) { syncSetStatus("error", "sync library didn't load (offline?)"); return false; }
  try {
    syncInstallLifecycle();
    syncEnsureClient();
    if (SYNC.status === "off" || SYNC.status === "error") syncSetStatus("connecting");
    const s = state.settings.sync;
    if (s.clockFloor) syncNoteStamp(s.clockFloor);
    if (!SYNC.log.length) {
      const row = await dbGet("settings", "syncLog").catch(() => null);
      if (row && Array.isArray(row.value)) SYNC.log = row.value;
    }
    await syncCleanOutbox();
    if (seed) await syncSeedLocal();
    if (!SYNC.heartbeat) SYNC.heartbeat = setInterval(syncTick, SYNC_T.heartbeat);
    syncSubscribe();
    const res = await syncCycle({ full: true, force: true });
    return !!res.reached;
  } catch (e) {
    syncLogError("connect", syncErrText(e));
    syncSetStatus("error", syncErrText(e));
    return false;
  }
}
function syncConnectQuiet() { return syncConnect().catch(() => false); }

async function syncDisconnect() {
  syncTeardown();
  state.settings.sync = null;
  await saveSettings();
  syncSetStatus("off");
}
