// やまびこシフト API（LINEログイン → LIFFのIDトークンで本人確認）
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
const CHANNEL_ID = Deno.env.get("LINE_CHANNEL_ID") ?? "2012523700";
const MSG_TOKEN = Deno.env.get("LINE_MESSAGING_TOKEN") ?? "";
const APP_URL = "https://liff.line.me/2012523700-AHlALqP2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
class HttpError extends Error { constructor(public status: number, public code: string) { super(code); } }

const MONTH_RE = /^\d{4}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;

async function verifyIdToken(idToken: string): Promise<{ sub: string; name: string }> {
  if (!CHANNEL_ID) throw new HttpError(500, "server_not_configured");
  const r = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: idToken, client_id: CHANNEL_ID }),
  });
  if (!r.ok) throw new HttpError(401, "invalid_token");
  const j = await r.json();
  if (!j.sub) throw new HttpError(401, "invalid_token");
  return { sub: String(j.sub), name: String(j.name ?? "") };
}

async function loadSettings() {
  const { data, error } = await sb.from("shift_settings").select("*").eq("id", 1).single();
  if (error) throw error;
  return data as { data: Record<string, unknown>; owner_id: string | null; claim_code: string };
}

function deadlineOf(month: string, day: number): Date {
  const [y, m] = month.split("-").map(Number);
  // 対象月の前月 day日 23:59:59 (JST)
  const prev = new Date(Date.UTC(y, m - 2, 1));
  const yy = prev.getUTCFullYear(), mm = prev.getUTCMonth() + 1;
  return new Date(`${yy}-${String(mm).padStart(2, "0")}-${String(day).padStart(2, "0")}T23:59:59+09:00`);
}

async function publicSettings(s: Awaited<ReturnType<typeof loadSettings>>) {
  const { data: staff } = await sb.from("shift_staff").select("id,nickname,is_manager");
  const nicknames: Record<string, string> = {};
  const managers: string[] = [];
  for (const r of staff ?? []) {
    if (r.nickname) nicknames[r.id] = r.nickname;
    if (r.is_manager) managers.push(r.id);
  }
  return { ...s.data, nicknames, managers, ownerId: s.owner_id };
}

function staffShape(st: any, reqs: any[], admin = false) {
  const months: Record<string, unknown> = {};
  for (const r of reqs) {
    months[r.month] = { ...(r.data ?? {}), submittedAt: r.submitted_at, firstSubmittedAt: r.first_submitted_at };
  }
  const base: Record<string, unknown> = { name: st.name, stores: st.store ? [st.store] : [], defTime: st.def_time, remindMin: st.remind_min ?? null, empType: st.emp_type ?? null, months };
  if (admin) { base.support = st.support_stores ?? []; base.ktId = st.kt_staff_id ?? null; base.lateOff = !!st.late_notify_off; }   // 店長だけに返す
  return base;
}

function pubShape(r: any) {
  return r ? { days: r.days, offs: r.offs, changes: r.changes ?? {}, publishedAt: r.published_at, publishedByName: r.published_by_name ?? null, stores: r.stores ?? {} } : null;
}

// 休業日の希望は受け付けない。closed は 'YYYY-MM-DD'（全店舗）か 'YYYY-MM-DD@店舗名'（その店舗だけ）
function dropClosed(month: string, days: Record<string, string>, closed: unknown, store: string | null) {
  const set = new Set(Array.isArray(closed) ? closed.map(String) : []);
  for (const d of Object.keys(days)) {
    const key = `${month}-${d.padStart(2, "0")}`;
    if (set.has(key) || (store && set.has(`${key}@${store}`))) delete days[d];
  }
  return days;
}

function cleanDays(days: unknown) {
  const out: Record<string, string> = {};
  if (!days || typeof days !== "object") return out;
  for (const [k, v] of Object.entries(days as Record<string, unknown>)) {
    const d = Number(k);
    if (!(d >= 1 && d <= 31) || typeof v !== "string") continue;
    if (v === "any" || v === "off") out[String(d)] = v;
    else if (/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(v)) out[String(d)] = v;
  }
  return out;
}

// ---- LINEメッセージ送信（Messaging API） ----
async function linePush(to: string[], text: string): Promise<string> {
  if (!MSG_TOKEN) return "no_token";
  const results: string[] = [];
  for (let i = 0; i < to.length; i += 500) {
    const r = await fetch("https://api.line.me/v2/bot/message/multicast", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${MSG_TOKEN}` },
      body: JSON.stringify({ to: to.slice(i, i + 500), messages: [{ type: "text", text }] }),
    });
    results.push(r.ok ? "ok" : `${r.status}:${(await r.text()).slice(0, 200)}`);
  }
  return results.join(",");
}
function jstNow() { return new Date(Date.now() + 9 * 3600 * 1000); }
function nextMonthJst() {
  const n = jstNow(); const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
function upcomingRemindMonth() {
  const n = jstNow(); const add = n.getUTCDate() >= 21 ? 2 : 1;
  const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + add, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
function remindText(month: string) {
  return `【やまびこシフト】\n${Number(month.slice(5))}月のシフト希望がまだ提出されていません。\n締切は過ぎましたが、今からでも提出できます（提出後の変更はできません）。\n\nこちらから提出してください👇\n${APP_URL}`;
}
async function runRemind(month: string) {
  const { data: done } = await sb.from("shift_reminders").select("month").eq("month", month).maybeSingle();
  if (done) return { skipped: true };
  if (!MSG_TOKEN) return { error: "no_token" };
  const [{ data: staff }, { data: reqs }] = await Promise.all([
    sb.from("shift_staff").select("id"),
    sb.from("shift_requests").select("staff_id,submitted_at").eq("month", month),
  ]);
  const submitted = new Set((reqs ?? []).filter((r) => r.submitted_at).map((r) => r.staff_id));
  const to = (staff ?? []).map((s) => s.id).filter((id) => !submitted.has(id));
  const result = to.length ? await linePush(to, remindText(month)) : "none";
  await sb.from("shift_reminders").insert({ month, recipients: to, result });
  return { month, count: to.length, result };
}

// ---- 勤怠給料システム（KOTANI TIME）との連携 ----
const KT_STORE: Record<string, string> = { "嬉野": "梅田" };   // シフトアプリの店舗名 → 勤怠の店舗名
async function ktCall(action: string, payload: Record<string, unknown> = {}) {
  const { data } = await sb.from("shift_settings").select("kt_url,kt_key").eq("id", 1).single();
  if (!data?.kt_url || !data?.kt_key) throw new HttpError(503, "kt_not_configured");
  const r = await fetch(data.kt_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, key: data.kt_key, ...payload }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(502, "kt_error");
  return j;
}
// 1日の予定労働時間（分）。休憩は法定の最低限（6時間超45分・8時間超60分）を引く。店舗間の空き時間は休憩に数える
const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
export function plannedOf(segs: { s: string; e: string }[]) {
  const v = [...segs].sort((a, b) => a.s.localeCompare(b.s));
  if (!v.length) return { work: 0, brk: 0, start: null as string | null, end: null as string | null };
  const span = v.reduce((n, g) => n + Math.max(0, toMin(g.e) - toMin(g.s)), 0);
  const gaps = v.slice(1).reduce((n, g, i) => n + Math.max(0, toMin(g.s) - toMin(v[i].e)), 0);
  const need = span > 8 * 60 ? 60 : span > 6 * 60 ? 45 : 0;
  const brk = Math.max(0, need - gaps);
  const end = v.reduce((a, g) => (toMin(g.e) > toMin(a) ? g.e : a), v[0].e);
  return { work: Math.max(0, span - brk), brk, start: v[0].s, end };
}
// 欠勤：作成中のシフトに { absent: [もとの出勤予定] } で入る（休み扱い。精勤手当の判定のため勤怠側へ送る）
const isAbsent = (v: unknown): v is { absent: { store: string; s: string; e: string }[] } =>
  !!v && typeof v === "object" && !Array.isArray(v) && Array.isArray((v as any).absent);
// 欠勤の日を勤怠側へ送る（月ごとに全件入れ替え）
async function syncAbsences(month: string) {
  const [{ data: sched }, { data: staff }] = await Promise.all([
    sb.from("shift_schedule").select("days").eq("month", month).maybeSingle(),
    sb.from("shift_staff").select("id,kt_staff_id").not("kt_staff_id", "is", null),
  ]);
  const kt = new Map((staff ?? []).map((s) => [s.id, s.kt_staff_id]));
  const rows: unknown[] = [];
  for (const [d, m] of Object.entries((sched?.days ?? {}) as Record<string, Record<string, unknown>>)) {
    for (const [uid, v] of Object.entries(m)) {
      const ktId = kt.get(uid); if (!ktId || !isAbsent(v)) continue;
      const first = [...v.absent].filter((g) => TIME_RE.test(g?.s ?? "")).sort((a, b) => a.s.localeCompare(b.s))[0];
      const date = `${month}-${String(d).padStart(2, "0")}`;
      rows.push({ kotani_staff_id: ktId, work_date: date, store_name: first ? (KT_STORE[first.store] ?? first.store) : null,
        start_at: first ? new Date(Date.parse(`${date}T00:00:00+09:00`) + toMin(first.s) * 60000).toISOString() : null, marked_by: (v as any).by ?? null });
    }
  }
  return await ktCall("syncAbsences", { month, rows });
}
// その月の「各スタッフ・各日の最初の開始時刻」を勤怠側へ送る（紐付け済みのスタッフのみ）。
// 送るのは公開済みのシフト（shift_published。スタッフが見ているシフト表と同じ）。作成中のシフト（shift_schedule）は送らない。
// 公開していない月・店舗の分は送らないので、勤怠側からも消える
async function syncStarts(month: string) {
  const [{ data: pub }, { data: staff }, { data: sched }] = await Promise.all([
    sb.from("shift_published").select("days").eq("month", month).maybeSingle(),
    sb.from("shift_staff").select("id,kt_staff_id").not("kt_staff_id", "is", null),
    sb.from("shift_schedule").select("days").eq("month", month).maybeSingle(),
  ]);
  // 欠勤にした日は、公開し直す前でも送らない（遅刻アラート・打刻なしにしない）
  const absentOn = (d: string, uid: string) => isAbsent(((sched?.days ?? {}) as any)[d]?.[uid]);
  const kt = new Map((staff ?? []).map((s) => [s.id, s.kt_staff_id]));
  const rows: unknown[] = [];
  for (const [d, list] of Object.entries((pub?.days ?? {}) as Record<string, any[]>)) {
    // 公開済みは 1 日ごとに [{ uid, store, s, e }]。スタッフごとにまとめる
    const byUid = new Map<string, { store: string; s: string; e: string }[]>();
    for (const x of Array.isArray(list) ? list : []) {
      if (!x?.uid || !TIME_RE.test(x.s ?? "") || !TIME_RE.test(x.e ?? "")) continue;
      if (!byUid.has(x.uid)) byUid.set(x.uid, []);
      byUid.get(x.uid)!.push({ store: x.store, s: x.s, e: x.e });
    }
    for (const [uid, v] of byUid) {
      const ktId = kt.get(uid); if (!ktId || !v.length || absentOn(d, uid)) continue;
      const first = [...v].sort((a: any, b: any) => a.s.localeCompare(b.s))[0] as any;
      const pl = plannedOf(v as any[]);
      const date = `${month}-${String(d).padStart(2, "0")}`;
      const base = Date.parse(`${date}T00:00:00+09:00`);
      const start = new Date(base + toMin(first.s) * 60000).toISOString();
      const endAt = new Date(base + toMin(pl.end!) * 60000).toISOString();
      rows.push({ kotani_staff_id: ktId, work_date: date, start_at: start, end_at: endAt, planned_min: pl.work, planned_break_min: pl.brk, store_name: KT_STORE[first.store] ?? first.store });
    }
  }
  return await ktCall("syncStarts", { month, rows });
}
// ---- 出勤リマインダーと遅刻アラート（5分ごとに cronTick で実行） ----
const WD = ["日", "月", "火", "水", "木", "金", "土"];
function storeMark(s: string) { return s.includes("嬉野") ? "🔴" : s.includes("京橋") ? "🔵" : s.includes("布施") ? "🟢" : "・"; }
function lab(t: string) { const [h, m] = t.split(":").map(Number); return `${h >= 24 ? "翌" + (h - 24) : h}:${String(m).padStart(2, "0")}`; }
function jstParts(ms: number) { const d = new Date(ms + 9 * 3600e3); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), wd: d.getUTCDay() }; }
const ym = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;
async function claimAlert(kind: string, staffId: string, ref: string) {
  const { error } = await sb.from("shift_alerts").insert({ kind, staff_id: staffId, ref });
  return !error;   // 既に送っていれば一意制約で失敗する（二重送信防止）
}
async function runReminders(now: number) {
  const { data: staff } = await sb.from("shift_staff").select("id,remind_min").not("remind_min", "is", null);
  if (!staff?.length) return { reminders: 0 };
  const maxMin = Math.max(...staff.map((s) => s.remind_min));
  const months = new Set<string>();
  for (let t = now; t <= now + (maxMin + 60) * 60000; t += 12 * 3600e3) { const p = jstParts(t); months.add(ym(p.y, p.m)); }
  const end = jstParts(now + (maxMin + 60) * 60000); months.add(ym(end.y, end.m));
  const [{ data: pubs }, { data: scheds }] = await Promise.all([
    sb.from("shift_published").select("month,days").in("month", [...months]),
    sb.from("shift_schedule").select("month,days").in("month", [...months]),
  ]);
  const absentOn = (month: string, d: string, uid: string) => isAbsent(((scheds ?? []).find((x) => x.month === month)?.days ?? {})[d]?.[uid]);
  let sent = 0;
  for (const st of staff) {
    for (const pub of pubs ?? []) {
      for (const [d, list] of Object.entries((pub.days ?? {}) as Record<string, any[]>)) {
        const mine = list.filter((x) => x.uid === st.id).sort((a, b) => a.s.localeCompare(b.s));
        if (!mine.length || absentOn(pub.month, d, st.id)) continue;   // 欠勤にした日は知らせない
        const [hh, mm] = mine[0].s.split(":").map(Number);
        const date = `${pub.month}-${String(d).padStart(2, "0")}`;
        const startMs = Date.parse(`${date}T00:00:00+09:00`) + (hh * 60 + mm) * 60000;
        const notifyAt = startMs - st.remind_min * 60000;
        if (!(notifyAt <= now && notifyAt > now - 10 * 60000 && startMs > now)) continue;
        if (!(await claimAlert("remind", st.id, `${date} ${mine[0].s}`))) continue;
        const p = jstParts(Date.parse(`${date}T12:00:00+09:00`));
        const text = `【やまびこシフト】出勤予定のお知らせ\n${p.m}/${p.d}(${WD[p.wd]})\n` +
          mine.map((x) => `${storeMark(x.store)}${x.store} ${lab(x.s)}〜${lab(x.e)}`).join("\n") +
          `\n\nシフト表はこちら👇\n${APP_URL}`;
        const r = await linePush([st.id], text);
        await sb.from("shift_alerts").update({ result: r }).eq("kind", "remind").eq("staff_id", st.id).eq("ref", `${date} ${mine[0].s}`);
        sent++;
      }
    }
  }
  return { reminders: sent };
}
async function runLateAlerts(now: number) {
  const { data: cfg } = await sb.from("shift_settings").select("kt_url,kt_key,owner_id").eq("id", 1).single();
  if (!cfg?.kt_url) return { late: 0 };
  const { rows } = await ktCall("noClockIn", { from: new Date(now - 20 * 60000).toISOString(), to: new Date(now - 60000).toISOString() });
  if (!rows?.length) return { late: 0 };
  const { data: staff } = await sb.from("shift_staff").select("id,name,nickname,kt_staff_id,is_manager,late_notify_off");
  // 「遅刻のLINE通知をしない」スタッフは、kotani_staff_id で一覧から除く（遅刻判定・給料計算はKOTANI TIME側のまま）
  const offKt = new Set((staff ?? []).filter((s) => s.late_notify_off && s.kt_staff_id).map((s) => s.kt_staff_id));
  const targets = (rows as any[]).filter((r) => !offKt.has(r.kotani_staff_id));
  const byKt = new Map((staff ?? []).filter((s) => s.kt_staff_id).map((s) => [s.kt_staff_id, s]));
  const admins = new Set<string>([...(staff ?? []).filter((s) => s.is_manager).map((s) => s.id), ...(cfg.owner_id ? [cfg.owner_id] : [])]);
  const lines: string[] = [];
  for (const r of targets) {
    const st = byKt.get(r.kotani_staff_id); if (!st) continue;
    const startJ = new Date(Date.parse(r.start_at) + 9 * 3600e3).toISOString().slice(11, 16);
    if (!(await claimAlert("late", st.id, `${r.work_date} ${startJ}`))) continue;
    const store = r.store_name === "梅田" ? "嬉野" : r.store_name;
    const res = await linePush([st.id], `【やまびこシフト】${startJ}からの${store}の出勤打刻が、まだ確認できません。\n出勤している場合は、勤怠システムで「出勤」を押してください。`);
    await sb.from("shift_alerts").update({ result: res }).eq("kind", "late").eq("staff_id", st.id).eq("ref", `${r.work_date} ${startJ}`);
    lines.push(`・${st.nickname || st.name}（${storeMark(store)}${store} ${startJ}〜）`);
  }
  if (lines.length && admins.size) await linePush([...admins], `【遅刻アラート】出勤時刻を過ぎても、出勤の打刻がありません\n${lines.join("\n")}`);
  return { late: lines.length };
}

// 勤怠システムの雇用区分（社員／アルバイト）をシフトアプリ側に写す
async function refreshEmpTypes(ktStaff: any[]) {
  const type = new Map(ktStaff.map((k) => [k.id, k.employment_type ?? null]));
  const { data } = await sb.from("shift_staff").select("id,kt_staff_id,emp_type").not("kt_staff_id", "is", null);
  for (const st of data ?? []) {
    const t = type.get(st.kt_staff_id) ?? null;
    if (t !== st.emp_type) await sb.from("shift_staff").update({ emp_type: t }).eq("id", st.id);
  }
}

function background(p: Promise<unknown>) {
  const safe = p.catch((e) => console.error("background", e));
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(safe); else return safe;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const { action, idToken } = body ?? {};
    // 自動リマインド（毎月21日0時にデータベースの予約処理から呼ばれる）
    if (action === "cronRemind") {
      const s0 = await sb.from("shift_settings").select("cron_key").eq("id", 1).single();
      if (!body.cronKey || body.cronKey !== s0.data?.cron_key) throw new HttpError(403, "forbidden");
      return json(await runRemind(nextMonthJst()));
    }
    if (action === "cronTick") {
      const s0 = await sb.from("shift_settings").select("cron_key").eq("id", 1).single();
      if (!body.cronKey || body.cronKey !== s0.data?.cron_key) throw new HttpError(403, "forbidden");
      if (!MSG_TOKEN) return json({ error: "no_token" });
      const now = Date.now();
      const out: Record<string, unknown> = {};
      try { Object.assign(out, await runReminders(now)); } catch (e) { console.error("reminders", e); out.remindError = true; }
      try { Object.assign(out, await runLateAlerts(now)); } catch (e) { console.error("late", e); out.lateError = true; }
      return json(out);
    }
    if (typeof idToken !== "string" || !idToken) throw new HttpError(401, "no_token");
    const user = await verifyIdToken(idToken);
    const uid = user.sub;

    let settings = await loadSettings();
    const { data: meRow } = await sb.from("shift_staff").select("*").eq("id", uid).maybeSingle();
    const isOwner = settings.owner_id === uid;
    const isAdmin = isOwner || !!meRow?.is_manager;
    const needAdmin = () => { if (!isAdmin) throw new HttpError(403, "forbidden"); };
    const month: string = body.month;
    const needMonth = () => { if (typeof month !== "string" || !MONTH_RE.test(month)) throw new HttpError(400, "bad_month"); };

    switch (action) {
      case "boot": {
        // オーナー登録（初回のみ、合言葉つきURLで開いたとき）
        if (!settings.owner_id && body.claim && body.claim === settings.claim_code) {
          await sb.from("shift_settings").update({ owner_id: uid, updated_at: new Date().toISOString() }).eq("id", 1);
          await sb.from("shift_staff").upsert({ id: uid, name: meRow?.name || user.name }, { onConflict: "id" });
          settings = await loadSettings();
        }
        const owner = settings.owner_id === uid;
        const { data: reqs } = await sb.from("shift_requests").select("*").eq("staff_id", uid);
        const { data: me2 } = await sb.from("shift_staff").select("*").eq("id", uid).maybeSingle();
        return json({
          uid,
          lineName: user.name,
          role: owner ? "owner" : me2?.is_manager ? "manager" : "staff",
          settings: await publicSettings(settings),
          mine: me2 ? staffShape(me2, reqs ?? []) : null,
        });
      }

      case "saveRequest": {
        needMonth();
        const name = String(body.name ?? "").trim().slice(0, 30);
        const store = String(body.store ?? "");
        const stores = (settings.data.stores as string[]) ?? [];
        if (!name) throw new HttpError(400, "no_name");
        if (!stores.includes(store)) throw new HttpError(400, "bad_store");
        const locked = (settings.data.locked as Record<string, boolean>) ?? {};
        if (locked[month]) throw new HttpError(403, "locked");
        const { data: prev } = await sb.from("shift_requests").select("*").eq("staff_id", uid).eq("month", month).maybeSingle();
        const dl = deadlineOf(month, Number(settings.data.deadline ?? 20));
        if (prev?.submitted_at && Date.now() > dl.getTime()) throw new HttpError(403, "past_deadline");
        const defTime = typeof body.defTime === "string" && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(body.defTime) ? body.defTime : null;
        const now = new Date().toISOString();
        const { error: e1 } = await sb.from("shift_staff").upsert(
          { id: uid, name, store, def_time: defTime ?? meRow?.def_time ?? null, updated_at: now }, { onConflict: "id" });
        if (e1) throw e1;
        const data = { days: dropClosed(month, cleanDays(body.days), settings.data.closed, store), note: String(body.note ?? "").slice(0, 400), stores: [store], defTime };
        const { error: e2 } = await sb.from("shift_requests").upsert({
          staff_id: uid, month, data, submitted_at: now, first_submitted_at: prev?.first_submitted_at ?? now,
        }, { onConflict: "staff_id,month" });
        if (e2) throw e2;
        const { data: reqs } = await sb.from("shift_requests").select("*").eq("staff_id", uid);
        const { data: me2 } = await sb.from("shift_staff").select("*").eq("id", uid).single();
        return json({ ok: true, mine: staffShape(me2, reqs ?? []) });
      }

      case "published": {
        needMonth();
        const { data } = await sb.from("shift_published").select("*").eq("month", month).maybeSingle();
        const pub = pubShape(data) as any;
        if (pub) {   // 各出勤に在籍店舗を付ける（在籍店舗のシフト表に応援出勤も出すため）
          const [{ data: staff }, { data: sched }] = await Promise.all([
            sb.from("shift_staff").select("id,store"),
            sb.from("shift_schedule").select("days").eq("month", month).maybeSingle(),
          ]);
          const home = new Map((staff ?? []).map((s) => [s.id, s.store]));
          // 欠勤にした人は、公開し直す前でもシフト表から外して「欠勤」として出す
          const absent: Record<string, any[]> = {};
          for (const [d, list] of Object.entries((pub.days ?? {}) as Record<string, any[]>)) {
            const keep: any[] = [];
            for (const x of list) {
              x.home = home.get(x.uid) ?? null;
              if (isAbsent((sched?.days as any)?.[d]?.[x.uid])) (absent[d] ??= []).push(x); else keep.push(x);
            }
            pub.days[d] = keep;
          }
          pub.absent = absent;
        }
        return json({ published: pub, settings: await publicSettings(settings) });
      }

      case "adminData": {
        needAdmin(); needMonth();
        const [{ data: staff }, { data: reqs }, { data: sched }, { data: pub }] = await Promise.all([
          sb.from("shift_staff").select("*"),
          sb.from("shift_requests").select("*").eq("month", month),
          sb.from("shift_schedule").select("*").eq("month", month).maybeSingle(),
          sb.from("shift_published").select("*").eq("month", month).maybeSingle(),
        ]);
        const all = (staff ?? []).map((st) => ({ id: st.id, data: staffShape(st, (reqs ?? []).filter((r) => r.staff_id === st.id), true) }));
        return json({
          all,
          schedule: sched ? { days: sched.days, updatedAt: sched.updated_at } : { days: {} },
          published: pubShape(pub),
          settings: await publicSettings(settings),
        });
      }

      case "assign": {
        needAdmin(); needMonth();
        const day = Number(body.day);
        if (!(day >= 1 && day <= 31)) throw new HttpError(400, "bad_day");
        const target = String(body.uid ?? "");
        let val: unknown = body.val ?? null;
        const cleanSegs = (arr: unknown) => {
          if (!Array.isArray(arr) || arr.length > 6) throw new HttpError(400, "bad_val");
          return arr.map((g: any) => {
            if (!g || typeof g.store !== "string" || !TIME_RE.test(g.s) || !TIME_RE.test(g.e)) throw new HttpError(400, "bad_val");
            return { store: g.store.slice(0, 30), s: g.s, e: g.e };
          });
        };
        const { data: before } = await sb.from("shift_schedule").select("days").eq("month", month).maybeSingle();
        const wasAbsent = isAbsent(((before?.days ?? {}) as any)[String(day)]?.[target]);
        if (isAbsent(val)) {
          val = { absent: cleanSegs((val as any).absent), by: meRow?.nickname || meRow?.name || "店長", at: new Date().toISOString() };
        } else if (val !== null && val !== "off") {
          if (!Array.isArray(val) || val.length > 6) throw new HttpError(400, "bad_val");
          val = val.map((g: any) => {
            if (!g || typeof g.store !== "string" || !TIME_RE.test(g.s) || !TIME_RE.test(g.e)) throw new HttpError(400, "bad_val");
            return { store: g.store.slice(0, 30), s: g.s, e: g.e };
          });
        }
        const { error } = await sb.rpc("shift_set_assign", { p_month: month, p_day: String(day), p_uid: target, p_val: val });
        if (error) throw error;
        const { data: pubRow } = await sb.from("shift_published").select("month").eq("month", month).maybeSingle();
        if (pubRow) {   // 公開後の変更は、誰がいつ変えたかを残す
          await sb.rpc("shift_mark_change", { p_month: month, p_day: String(day), p_uid: target, p_info: { by: uid, name: meRow?.nickname || meRow?.name || "店長", at: new Date().toISOString() } });
        }
        // 勤怠（KOTANI TIME）へは送らない。送るのは公開したとき（公開済みのシフトだけを送る）
        // ただし欠勤をつけた・外したときは、欠勤の日と開始時刻をすぐ送り直す（精勤手当・遅刻アラートのため）
        if (isAbsent(val) || wasAbsent) background(Promise.all([syncAbsences(month), syncStarts(month)]));
        return json({ ok: true, updatedAt: new Date().toISOString() });
      }

      case "publish": {
        // 店舗ごとに公開できる（store なし＝全店舗）。他の店舗の公開内容はそのまま残す
        needAdmin(); needMonth();
        const allStores = (settings.data.stores as string[]) ?? [];
        const targets = typeof body.store === "string" && allStores.includes(body.store) ? [body.store] : allStores;
        const [{ data: sched }, { data: staff }, { data: prev }] = await Promise.all([
          sb.from("shift_schedule").select("*").eq("month", month).maybeSingle(),
          sb.from("shift_staff").select("id,name,nickname,store"),
          sb.from("shift_published").select("*").eq("month", month).maybeSingle(),
        ]);
        const byId = new Map((staff ?? []).map((s) => [s.id, s]));
        const now = new Date().toISOString();
        const byName = meRow?.nickname || meRow?.name || "店長";
        const stores: Record<string, unknown> = { ...((prev?.stores ?? {}) as Record<string, unknown>) };
        for (const t of targets) stores[t] = { at: now, byName };
        const pubStores = Object.keys(stores);
        const days: Record<string, any[]> = {};
        // 今回公開しない店舗の分は、前回公開した内容のまま
        for (const [d, list] of Object.entries((prev?.days ?? {}) as Record<string, any[]>)) {
          const keep = list.filter((x) => !targets.includes(x.store) && pubStores.includes(x.store));
          if (keep.length) days[d] = keep;
        }
        const offs: Record<string, string[]> = {};
        for (const [d, m] of Object.entries((sched?.days ?? {}) as Record<string, Record<string, unknown>>)) {
          for (const [id, v] of Object.entries(m)) {
            const st = byId.get(id);
            if (v === "off" || isAbsent(v)) { if (st?.store && pubStores.includes(st.store)) (offs[d] ??= []).push(id); continue; }
            if (!Array.isArray(v)) continue;
            for (const g of v as any[]) if (targets.includes(g.store)) (days[d] ??= []).push({ uid: id, name: st?.nickname || st?.name || "", store: g.store, s: g.s, e: g.e });
          }
        }
        // 店舗を移した人（例：京橋→嬉野）：選んだ店舗のシフトが変わった人のその日だけは、ほかの公開済み店舗の分も一緒に公開する。
        // それ以外の人の、ほかの店舗の作成中の変更は公開しない（その店舗の公開ボタンを押したときに公開）
        let moved = 0;
        if (prev && targets.length === 1) {
          const t = targets[0];
          const others = Object.keys((prev.stores ?? {}) as Record<string, unknown>).filter((s) => s !== t);
          const sd = (sched?.days ?? {}) as Record<string, Record<string, unknown>>;
          const pd = (prev.days ?? {}) as Record<string, any[]>;
          const k = (v: any[]) => v.map((g) => `${g.store}${g.s}${g.e}`).sort().join("|");
          for (const d of new Set([...Object.keys(pd), ...Object.keys(sd)])) {
            const ids = new Set([...(pd[d] ?? []).map((x) => x.uid), ...Object.keys(sd[d] ?? {})]);
            for (const id of ids) {
              const v = sd[d]?.[id];
              const draft = Array.isArray(v) ? (v as any[]) : [];
              const before = (pd[d] ?? []).filter((x) => x.uid === id && x.store === t);
              if (k(before) === k(draft.filter((g) => g.store === t))) continue;   // 選んだ店舗で変わっていない人はそのまま
              const oldOther = (pd[d] ?? []).filter((x) => x.uid === id && others.includes(x.store));
              const newOther = draft.filter((g) => others.includes(g.store));
              if (k(oldOther) === k(newOther)) continue;
              const st = byId.get(id);
              days[d] = (days[d] ?? []).filter((x) => !(x.uid === id && others.includes(x.store)));
              for (const g of newOther) days[d].push({ uid: id, name: st?.nickname || st?.name || "", store: g.store, s: g.s, e: g.e });
              if (!days[d].length) delete days[d];
              moved++;
            }
          }
        }
        for (const d of Object.keys(days)) days[d].sort((a, b) => a.store.localeCompare(b.store, "ja") || a.s.localeCompare(b.s) || a.name.localeCompare(b.name, "ja"));
        const changes = (sched?.changes ?? {}) as Record<string, unknown>;
        const row = { month, days, offs, changes, stores, published_at: now, published_by: uid, published_by_name: byName };
        const { error } = await sb.from("shift_published").upsert(row, { onConflict: "month" });
        if (error) throw error;
        background(syncStarts(month));
        // 再公開のとき：シフトが変わったスタッフに、変わった日（今日以降）をLINEで知らせる
        let notified = 0;
        if (body.notify && prev && MSG_TOKEN) {
          const prevStores = Object.keys((prev.stores ?? {}) as Record<string, unknown>);
          // 比べる店舗：今回はじめて公開する店舗は除く（はじめての公開で全員に「休み→出勤」と届かないように）
          const watch = pubStores.filter((s) => !targets.includes(s) || prevStores.includes(s));
          // 今日（朝8時区切り）より前の日は知らせない
          const bt = new Date(Date.now() + 9 * 3600e3 - 8 * 3600e3), curYm = ym(bt.getUTCFullYear(), bt.getUTCMonth() + 1);
          const minDay = month > curYm ? 1 : month < curYm ? 99 : bt.getUTCDate();
          const segsBy = (src: Record<string, any[]>, d: string, id: string) =>
            (src[d] ?? []).filter((x) => x.uid === id && watch.includes(x.store)).map((x) => ({ store: x.store, s: x.s, e: x.e })).sort((a, b) => a.s.localeCompare(b.s));
          const key = (v: { store: string; s: string; e: string }[]) => v.map((g) => `${g.store}${g.s}${g.e}`).join("|");
          const show = (v: { store: string; s: string; e: string }[]) => v.length ? v.map((g) => `${storeMark(g.store)}${g.store} ${lab(g.s)}〜${lab(g.e)}`).join("・") : "休み";
          const msgs = new Map<string, string[]>();
          const allDays = new Set([...Object.keys(prev.days ?? {}), ...Object.keys(days)]);
          for (const d of [...allDays].sort((a, b) => Number(a) - Number(b))) {
            if (Number(d) < minDay) continue;
            const ids = new Set([...((prev.days as any)?.[d] ?? []).map((x: any) => x.uid), ...(days[d] ?? []).map((x) => x.uid)]);
            for (const id of ids) {
              if (isAbsent((sched?.days as any)?.[d]?.[id])) continue;   // 欠勤にした日は知らせない
              const a = segsBy((prev.days ?? {}) as Record<string, any[]>, d, id), b = segsBy(days, d, id);
              if (key(a) === key(b)) continue;
              const p = jstParts(Date.parse(`${month}-${String(d).padStart(2, "0")}T12:00:00+09:00`));
              (msgs.get(id) ?? msgs.set(id, []).get(id)!).push(`${p.m}/${p.d}(${WD[p.wd]}) ${show(a)} → ${show(b)}`);
            }
          }
          for (const [id, lines] of msgs) {
            const r = await linePush([id], `【やまびこシフト】あなたのシフトが変更されました\n\n${lines.join("\n")}\n\n━━━━━━━━━━━━\n⚠️ シフトは必ずアプリで\n　　確認するようにしてください。\n━━━━━━━━━━━━\n\nシフト表はこちら👇\n${APP_URL}`);
            if (r === "ok") notified++;
          }
        }
        return json({ ok: true, published: pubShape(row), notified, moved });
      }

      case "unpublish": {
        // 公開を取り消す（store なし＝全店舗）。作成中のシフトはそのまま残る
        needAdmin(); needMonth();
        const { data: prev } = await sb.from("shift_published").select("*").eq("month", month).maybeSingle();
        if (!prev) return json({ ok: true, published: null });
        const allStores = (settings.data.stores as string[]) ?? [];
        const target = typeof body.store === "string" && allStores.includes(body.store) ? body.store : null;
        const stores: Record<string, unknown> = { ...((prev.stores ?? {}) as Record<string, unknown>) };
        if (target) delete stores[target];
        if (!target || !Object.keys(stores).length) {
          const { error } = await sb.from("shift_published").delete().eq("month", month);
          if (error) throw error;
          await sb.from("shift_schedule").update({ changes: {} }).eq("month", month);
          background(syncStarts(month));   // 公開を取り消した分は勤怠側からも消す
          return json({ ok: true, published: null });
        }
        const days: Record<string, any[]> = {};
        for (const [d, list] of Object.entries((prev.days ?? {}) as Record<string, any[]>)) {
          const keep = list.filter((x) => x.store !== target);
          if (keep.length) days[d] = keep;
        }
        const { data: staff } = await sb.from("shift_staff").select("id,store");
        const homeOf = new Map((staff ?? []).map((s) => [s.id, s.store]));
        const offs: Record<string, string[]> = {};
        for (const [d, ids] of Object.entries((prev.offs ?? {}) as Record<string, string[]>)) {
          const keep = ids.filter((id) => homeOf.get(id) !== target);
          if (keep.length) offs[d] = keep;
        }
        const { data: row, error } = await sb.from("shift_published").update({ days, offs, stores }).eq("month", month).select("*").single();
        if (error) throw error;
        background(syncStarts(month));   // 公開を取り消した店舗の分は勤怠側からも消す
        return json({ ok: true, published: pubShape(row) });
      }

      case "saveSettings": {
        needAdmin();
        const s = body.settings ?? {};
        const next: Record<string, unknown> = { ...settings.data };
        if (Array.isArray(s.stores)) next.stores = s.stores.map((x: unknown) => String(x).trim().slice(0, 20)).filter(Boolean).slice(0, 10);
        if (TIME_RE.test(s.open ?? "")) next.open = s.open;
        if (TIME_RE.test(s.close ?? "")) next.close = s.close;
        if (Number(s.deadline) >= 1 && Number(s.deadline) <= 28) next.deadline = Number(s.deadline);
        if (s.labor && typeof s.labor === "object") {   // 社員の労働時間の計算（週の法定労働時間・1か月単位の変形労働時間制の適用開始月）
          next.labor = { weekly: Number(s.labor.weekly) === 40 ? 40 : 44, henkeiFrom: MONTH_RE.test(s.labor.henkeiFrom ?? "") ? s.labor.henkeiFrom : null };
        }
        if (Array.isArray(s.closed)) {   // 休業日（'YYYY-MM-DD'＝全店舗、'YYYY-MM-DD@店舗名'＝その店舗だけ）
          const valid = (Array.isArray(next.stores) ? next.stores : []) as string[];
          next.closed = [...new Set(s.closed.map(String).filter((x: string) => {
            const [d, st] = x.split("@");
            return /^\d{4}-\d{2}-\d{2}$/.test(d) && (st === undefined || valid.includes(st));
          }))].sort().slice(-1000);
        }
        if (s.locked && typeof s.locked === "object") {
          const l: Record<string, boolean> = {};
          for (const [k, v] of Object.entries(s.locked)) if (MONTH_RE.test(k) && v) l[k] = true;
          next.locked = l;
        }
        const { error } = await sb.from("shift_settings").update({ data: next, updated_at: new Date().toISOString() }).eq("id", 1);
        if (error) throw error;
        settings = await loadSettings();
        return json({ ok: true, settings: await publicSettings(settings) });
      }

      case "setNickname": {
        needAdmin();
        const nick = String(body.nickname ?? "").trim().slice(0, 6) || null;
        const { error } = await sb.from("shift_staff").update({ nickname: nick }).eq("id", String(body.uid ?? ""));
        if (error) throw error;
        return json({ ok: true, settings: await publicSettings(settings) });
      }

      case "setSupport": {
        needAdmin();
        const valid = (settings.data.stores as string[]) ?? [];
        const list = Array.isArray(body.stores) ? body.stores.map(String).filter((x: string) => valid.includes(x)) : [];
        const { error } = await sb.from("shift_staff").update({ support_stores: [...new Set(list)] }).eq("id", String(body.uid ?? ""));
        if (error) throw error;
        return json({ ok: true });
      }

      case "ktStaff": {
        needAdmin();
        const r = await ktCall("staff");
        background(refreshEmpTypes(r.staff ?? []));
        return json(r);
      }

      case "setKtLink": {
        needAdmin();
        const ktId = body.ktId ? String(body.ktId) : null;
        if (ktId && !/^[0-9a-f-]{36}$/.test(ktId)) throw new HttpError(400, "bad_id");
        let empType: string | null = null;
        if (ktId) { try { empType = ((await ktCall("staff")).staff ?? []).find((k: any) => k.id === ktId)?.employment_type ?? null; } catch { /* 取れなくても紐付けは続ける */ } }
        const { error } = await sb.from("shift_staff").update({ kt_staff_id: ktId, emp_type: empType }).eq("id", String(body.uid ?? ""));
        if (error) throw error;
        const { data: months } = await sb.from("shift_published").select("month").order("month", { ascending: false }).limit(3);
        background(Promise.all((months ?? []).map((m) => syncStarts(m.month))));
        return json({ ok: true });
      }

      case "lateness": {
        needAdmin(); needMonth();
        await Promise.all([syncStarts(month), syncAbsences(month)]);   // 公開済みの最新のシフトと、欠勤で判定する
        const kt = await ktCall("lateness", { month });
        const { data: staff } = await sb.from("shift_staff").select("id,kt_staff_id");
        const byKt = new Map((staff ?? []).filter((s) => s.kt_staff_id).map((s) => [s.kt_staff_id, s.id]));
        return json({ rule: kt.rule, staff: (kt.staff ?? []).map((k: any) => ({ ...k, uid: byKt.get(k.id) ?? null })) });
      }

      case "saveRequestFor": {
        // 店長がスタッフの希望を代わりに入力・変更する（締切・受付停止に関係なく可能）
        needAdmin(); needMonth();
        const target = String(body.uid ?? "");
        const { data: st } = await sb.from("shift_staff").select("*").eq("id", target).maybeSingle();
        if (!st) throw new HttpError(404, "no_staff");
        const stores = (settings.data.stores as string[]) ?? [];
        const store = stores.includes(String(body.store ?? "")) ? String(body.store) : st.store;
        const { data: prev } = await sb.from("shift_requests").select("*").eq("staff_id", target).eq("month", month).maybeSingle();
        const defTime = typeof body.defTime === "string" && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(body.defTime) ? body.defTime : (prev?.data?.defTime ?? null);
        const now = new Date().toISOString();
        if (store && store !== st.store) await sb.from("shift_staff").update({ store, updated_at: now }).eq("id", target);
        const data = { days: dropClosed(month, cleanDays(body.days), settings.data.closed, store || null), note: String(body.note ?? "").slice(0, 400), stores: store ? [store] : [], defTime, editedBy: uid, editedByName: meRow?.nickname || meRow?.name || "店長", editedAt: now };
        const { error } = await sb.from("shift_requests").upsert({
          staff_id: target, month, data, submitted_at: prev?.submitted_at ?? now, first_submitted_at: prev?.first_submitted_at ?? now,
        }, { onConflict: "staff_id,month" });
        if (error) throw error;
        const [{ data: st2 }, { data: reqs }] = await Promise.all([
          sb.from("shift_staff").select("*").eq("id", target).single(),
          sb.from("shift_requests").select("*").eq("staff_id", target).eq("month", month),
        ]);
        return json({ ok: true, staff: staffShape(st2, reqs ?? [], true) });
      }

      case "setRemindFor": {
        needAdmin();
        const min = body.min == null ? null : Number(body.min);
        if (min !== null && ![30, 60, 120, 180, 360, 720, 1440].includes(min)) throw new HttpError(400, "bad_min");
        const uids = Array.isArray(body.uids) ? body.uids.map(String).slice(0, 500) : [];
        if (!uids.length) throw new HttpError(400, "no_uids");
        const { error } = await sb.from("shift_staff").update({ remind_min: min }).in("id", uids);
        if (error) throw error;
        return json({ ok: true });
      }

      case "setLateOff": {
        // 遅刻のLINE通知をしないスタッフを選ぶ（保存はシフトアプリ側）
        needAdmin();
        const uids = Array.isArray(body.uids) ? body.uids.map(String).slice(0, 500) : [];
        if (!uids.length) throw new HttpError(400, "no_uids");
        const { error } = await sb.from("shift_staff").update({ late_notify_off: !!body.off }).in("id", uids);
        if (error) throw error;
        return json({ ok: true });
      }

      case "testRemind": {
        if (!isOwner) throw new HttpError(403, "forbidden");
        const result = await linePush([uid], "【やまびこシフト】テスト送信です。\nこのメッセージが届いていれば、毎月21日0時の自動リマインドが届きます。\n" + APP_URL);
        return json({ ok: result === "ok", result });
      }

      case "reminders": {
        needAdmin();
        const { data } = await sb.from("shift_reminders").select("month,sent_at,recipients,result").order("month", { ascending: false }).limit(6);
        let quota: unknown = null;
        if (MSG_TOKEN) {
          try {
            const h = { Authorization: `Bearer ${MSG_TOKEN}` };
            const [q, c] = await Promise.all([fetch("https://api.line.me/v2/bot/message/quota", { headers: h }).then((r) => r.json()), fetch("https://api.line.me/v2/bot/message/quota/consumption", { headers: h }).then((r) => r.json())]);
            quota = { limit: q.type === "limited" ? q.value : null, used: c.totalUsage ?? null };
          } catch { /* 取得できなくても続ける */ }
        }
        const { count: remindUsers } = await sb.from("shift_staff").select("id", { count: "exact", head: true }).not("remind_min", "is", null);
        return json({ reminders: (data ?? []).map((r) => ({ month: r.month, sentAt: r.sent_at, count: (r.recipients as unknown[]).length, ok: r.result === "ok" || r.result === "none" })), hasToken: !!MSG_TOKEN, next: upcomingRemindMonth(), quota, remindUsers: remindUsers ?? 0 });
      }

      case "setManager": {
        if (!isOwner) throw new HttpError(403, "forbidden");
        const { error } = await sb.from("shift_staff").update({ is_manager: !!body.on }).eq("id", String(body.uid ?? ""));
        if (error) throw error;
        return json({ ok: true, settings: await publicSettings(settings) });
      }

      default:
        throw new HttpError(400, "unknown_action");
    }
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code }, e.status);
    console.error(e);
    return json({ error: "server_error" }, 500);
  }
});
