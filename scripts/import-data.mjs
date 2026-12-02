// Imports CSV exports from the old Lovable Cloud backend into your own Supabase project,
// remapping every user_id to your NEW auth user id.
//
// Usage:
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
//   node scripts/import-data.mjs --dir ./export --new-user-id <uuid> [--old-user-id <uuid>] [--dry-run]
//
// Put one CSV per table in --dir, named exactly like the table (jobs.csv, contacts.csv, outreach_settings.csv, ...).
// Rows are upserted, so re-running is safe. app_user_connections is NOT imported: its tokens were encrypted
// with Lovable's key — just click "Connect my Gmail" again.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";

const TABLES = [
  // order matters: jobs before contacts (contacts.job_id references jobs.id)
  { name: "outreach_settings", conflict: "user_id" },
  { name: "jobs", conflict: "id" },
  { name: "contacts", conflict: "id" },
  { name: "internal_contacts", conflict: "id" },
  { name: "internal_people", conflict: "id" },
  { name: "naukri_bumps", conflict: "id" },
  { name: "gmail_test_history", conflict: "id" },
  { name: "gmail_status_managers", conflict: "user_id" },
  { name: "walkin_updates", conflict: "id" },
  { name: "apollo_keys", conflict: "user_id" },
  { name: "hunter_keys", conflict: "user_id" },
  { name: "snov_keys", conflict: "user_id" },
];

const ARRAY_COLUMNS = new Set(["target_titles", "excluded_companies", "public_emails"]);
const BOOL = /^(true|false|t|f)$/i;

export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", i = 0, quoted = false;
  text = text.replace(/^﻿/, "");
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (c === '"') { quoted = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"') { quoted = true; i++; continue; }
    if (c === ",") { row.push(field); field = ""; i++; continue; }
    if (c === "\r") { i++; continue; }
    if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; i++; continue; }
    field += c; i++;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows.filter((r) => r.length > 1 || r[0] !== "");
  return (body ?? []).map((r) => Object.fromEntries(header.map((h, j) => [h.trim(), r[j] ?? ""])));
}

export function parseArray(v) {
  const s = v.trim();
  if (!s) return [];
  if (s.startsWith("[")) return JSON.parse(s);
  if (s.startsWith("{")) {
    const inner = s.slice(1, -1);
    if (!inner) return [];
    return [...inner.matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)].map((m) => (m[1] ?? m[2]).replace(/\\"/g, '"').trim());
  }
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

export function coerceRow(row, { oldUserId, newUserId, knownColumns, extraTo }) {
  const out = {};
  const extra = {};
  for (const [k, raw] of Object.entries(row)) {
    let v = raw === "" ? null : raw;
    if (k === "user_id") {
      if (oldUserId && v !== oldUserId) return null; // another user's row: skip
      v = newUserId;
    } else if (ARRAY_COLUMNS.has(k)) {
      v = parseArray(raw);
    } else if (v !== null && BOOL.test(v) && !/(_id|email|name|title|url|text|body|subject|keywords|detail)$/.test(k)) {
      v = /^t/i.test(v);
    } else if (k === "data" && v) {
      try { v = JSON.parse(v); } catch { /* keep string */ }
    }
    if (knownColumns && !knownColumns.has(k) && extraTo) extra[k] = v;
    else out[k] = v;
  }
  if (extraTo && Object.keys(extra).length) out[extraTo] = { ...(out[extraTo] ?? {}), ...extra };
  if (!("user_id" in out)) out.user_id = newUserId;
  return out;
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const dir = arg("dir");
  const newUserId = arg("new-user-id");
  const oldUserId = arg("old-user-id");
  const dryRun = process.argv.includes("--dry-run");
  if (!dir || !newUserId) throw new Error("Usage: node scripts/import-data.mjs --dir <folder> --new-user-id <uuid> [--old-user-id <uuid>] [--dry-run]");
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  const db = createClient(url, key, { auth: { persistSession: false } });

  for (const t of TABLES) {
    const file = join(dir, `${t.name}.csv`);
    if (!existsSync(file)) { console.log(`- ${t.name}: no CSV, skipped`); continue; }
    const rows = parseCsv(readFileSync(file, "utf8"))
      .map((r) => coerceRow(r, { oldUserId, newUserId }))
      .filter(Boolean);
    if (dryRun) { console.log(`- ${t.name}: ${rows.length} rows (dry run)`); continue; }
    let done = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from(t.name).upsert(rows.slice(i, i + 500), { onConflict: t.conflict });
      if (error) throw new Error(`${t.name}: ${error.message}`);
      done += Math.min(500, rows.length - i);
    }
    console.log(`✓ ${t.name}: ${done} rows`);
  }
  console.log("Done. Re-upload your resume in the dashboard (Search & template) and reconnect Gmail.");
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("import-data.mjs")) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
