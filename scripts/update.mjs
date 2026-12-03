// 毎朝GitHub Actionsで実行: 人物ネットワーク作成 → 番組・ニュース収集 → 照合 → 暗号化して保存
import fs from "node:fs/promises";
import { encryptJSON, decryptJSON } from "./crypto.mjs";
import { norm, parseRadikoXml, parseRss, extractJSON, buildNetwork, buildIndex, matchProgram } from "./lib.mjs";

const env = process.env;
const PASS = env.PASSPHRASE;
const GEMINI_KEY = env.GEMINI_API_KEY || "";
const CLAUDE_KEY = env.ANTHROPIC_API_KEY || "";
const NHK_KEY = env.NHK_API_KEY || "";
const GEMINI_MODEL = env.GEMINI_MODEL || "gemini-3.1-flash-lite";
const CLAUDE_MODEL = env.CLAUDE_MODEL || "claude-haiku-5-5";
const NETWORK_MAX_AGE_DAYS = 30;
const DAYS = 7;
const UA = "Mozilla/5.0 (TsunagaRadar; personal use)";

const log = [];
const note = (msg) => { console.log(msg); log.push(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!PASS) { console.error("PASSPHRASE（合言葉）が設定されていません"); process.exit(1); }

async function readEnc(path, fallback) {
  try { return await decryptJSON(await fs.readFile(path, "utf8"), PASS); }
  catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw new Error(`${path} を復号できません。GitHubのSecret「PASSPHRASE」とページの合言葉が一致しているか確認してください`);
  }
}
async function writeEnc(path, obj) { await fs.writeFile(path, await encryptJSON(obj, PASS)); }

// 日本時間の日付
function jstDate(offsetDays = 0) {
  const d = new Date(Date.now() + 9 * 3600e3 + offsetDays * 86400e3);
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

async function fetchText(url, opts = {}, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...opts, headers: { "User-Agent": UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(2000);
    }
  }
}

// ---------------- AI ----------------
let geminiLast = 0;
async function gemini(prompt, { search = false, json = false } = {}) {
  if (!GEMINI_KEY) return null;
  const wait = 4500 - (Date.now() - geminiLast); // 無料枠の回数制限に配慮
  if (wait > 0) await sleep(wait);
  geminiLast = Date.now();
  const body = { contents: [{ role: "user", parts: [{ text: prompt }] }] };
  if (search) body.tools = [{ google_search: {} }];
  else if (json) body.generationConfig = { responseMimeType: "application/json" };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`;
  for (let i = 0; i < 3; i++) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
    if (res.status === 429 || res.status >= 500) { await sleep(20000 * (i + 1)); continue; }
    const j = await res.json();
    if (!res.ok) throw new Error(`Gemini: ${j.error?.message || res.status}`);
    const parts = j.candidates?.[0]?.content?.parts || [];
    return parts.map((p) => p.text || "").join("");
  }
  throw new Error("Gemini: 混雑のため応答なし");
}

async function claude(prompt) {
  if (!CLAUDE_KEY) return null;
  for (let i = 0; i < 3; i++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": CLAUDE_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 3000, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(90000),
    });
    if (res.status === 429 || res.status === 529 || res.status >= 500) { await sleep(15000 * (i + 1)); continue; }
    const j = await res.json();
    if (!res.ok) throw new Error(`Claude: ${j.error?.message || res.status}`);
    return (j.content || []).map((c) => c.text || "").join("");
  }
  throw new Error("Claude: 混雑のため応答なし");
}

const networkPrompt = (name, hint) => `あなたは日本の芸能・お笑い・ラジオ・スポーツに詳しいリサーチャーです。
「${name}」${hint ? `（${hint}）` : ""}について調べ、次の形のJSONだけを返してください（説明文は不要）。

{"kind":"個人 / コンビ・グループ / その他","description":"誰なのか20字以内（同名の人が複数いる場合は最も有名な人と、その旨）","members":["コンビ・グループの場合のメンバーの芸名"],"aliases":["よく使われる別名・旧芸名"],"related":[{"name":"人物名（芸名の正式表記）","relation":"どういう繋がりか15字以内（例: 長年のラジオ共演者）","strength":3}]}

- related には、共演・師弟・同じ番組や事務所・コンビ相手・ライバル・親しい交友など、繋がりが深い実在の人物（コンビ・グループ名も可）を15件。
- strength は繋がりの深さ 1〜3（3が最も深い）。
- 確信が持てない人物は入れないこと。架空の人物や推測は禁止。`;

async function buildNetworkCache(favorites, hints, cache) {
  const now = Date.now();
  for (const fav of favorites) {
    const c = cache[fav] || {};
    const hint = hints[fav] || "";
    const fresh = c.builtAt && now - c.builtAt < NETWORK_MAX_AGE_DAYS * 86400e3 && (c.hint || "") === hint;
    const needClaude = CLAUDE_KEY && (!c.claude || !fresh);
    const needGemini = GEMINI_KEY && (!c.gemini || !fresh);
    if (!needClaude && !needGemini) continue;
    note(`人物ネットワーク作成: ${fav}`);
    const [cl, ge] = await Promise.allSettled([
      needClaude ? claude(networkPrompt(fav, hint)) : Promise.resolve(null),
      needGemini ? gemini(networkPrompt(fav, hint), { json: true }) : Promise.resolve(null),
    ]);
    const next = { ...c, builtAt: now, hint };
    if (!fresh) { delete next.claude; delete next.gemini; }
    if (cl.status === "fulfilled" && cl.value) next.claude = extractJSON(cl.value) || c.claude;
    else if (cl.status === "rejected") note(`  Claude失敗: ${cl.reason.message}`);
    if (ge.status === "fulfilled" && ge.value) next.gemini = extractJSON(ge.value) || c.gemini;
    else if (ge.status === "rejected") note(`  Gemini失敗: ${ge.reason.message}`);
    cache[fav] = next;
  }
  // 好きな人リストから消えた人のキャッシュは削除
  for (const k of Object.keys(cache)) if (!favorites.includes(k)) delete cache[k];
  return cache;
}

// ---------------- 番組 ----------------
// radiko: 全国47エリア（エリアフリー会員なので全局聴ける）。北海道の局には印をつける
async function fetchRadiko() {
  const progs = [];
  const seen = new Set();
  const hokkaido = new Set();
  const jobs = [];
  for (let a = 1; a <= 47; a++) for (let d = 0; d < DAYS; d++) jobs.push([`JP${a}`, jstDate(d).replace(/-/g, "")]);
  let fail = 0;
  const worker = async () => {
    while (jobs.length) {
      const [area, ymd] = jobs.shift();
      try {
        const xml = await fetchText(`https://radiko.jp/v3/program/date/${ymd}/${area}.xml`);
        for (const p of parseRadikoXml(xml)) {
          if (area === "JP1") hokkaido.add(p.stationId);
          const id = `${p.stationId}-${p.ft}`;
          if (seen.has(id)) continue;
          seen.add(id);
          progs.push({ ...p, id: "r-" + id, source: "radiko", platform: "ラジオ（radiko）" });
        }
      } catch (e) { if (++fail <= 5) note(`radiko ${area} ${ymd} 取得失敗: ${e.message}`); }
      await sleep(250);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  for (const p of progs) p.local = hokkaido.has(p.stationId);
  if (fail > 5) note(`radiko 取得失敗 計${fail}件`);
  note(`radiko: ${progs.length}番組`);
  return progs;
}

// NHK番組表API（キーがある場合のみ）。010=札幌
async function fetchNHK() {
  if (!NHK_KEY) return [];
  const progs = [];
  const collect = (o, svc) => {
    if (Array.isArray(o)) return o.forEach((x) => collect(x, svc));
    if (!o || typeof o !== "object") return;
    const title = o.title || o.name;
    const start = o.start_time || o.startDate;
    if (title && start && typeof title === "string") {
      const strs = [];
      const walk = (v) => { if (typeof v === "string") strs.push(v); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
      walk(o);
      progs.push({
        id: `n-${svc}-${start}`, source: "nhk", platform: "地上波", channel: svc === "g1" ? "NHK総合（札幌）" : "NHK Eテレ",
        title, start, end: o.end_time || o.endDate || null, performers: "", text: strs.join(" "), url: o.url?.pc || o.url || "",
      });
      return;
    }
    Object.values(o).forEach((v) => collect(v, svc));
  };
  for (const svc of ["g1", "e1"]) {
    for (let d = 0; d < DAYS; d++) {
      const date = jstDate(d);
      for (const url of [
        `https://api.nhk.or.jp/v2/pg/list/010/${svc}/${date}.json?key=${NHK_KEY}`,
      ]) {
        try { collect(JSON.parse(await fetchText(url)), svc); }
        catch (e) { note(`NHK ${svc} ${date} 取得失敗: ${e.message}`); }
      }
      await sleep(300);
    }
  }
  note(`NHK: ${progs.length}番組`);
  return progs;
}

// TVer（非公式の仕組みを利用。仕様変更で動かなくなることがあります）
async function fetchTVer(names) {
  const progs = [];
  let uid, token;
  try {
    const r = JSON.parse(await fetchText("https://platform-api.tver.jp/v2/api/platform_users/browser/create", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "device_type=pc",
    }));
    uid = r.result?.platform_uid; token = r.result?.platform_token;
    if (!uid) throw new Error("トークンなし");
  } catch (e) { note(`TVer 接続失敗: ${e.message}`); return progs; }
  for (const name of names) {
    try {
      const url = `https://platform-api.tver.jp/service/api/v1/callKeywordSearch?platform_uid=${uid}&platform_token=${token}&keyword=${encodeURIComponent(name)}`;
      const j = JSON.parse(await fetchText(url, { headers: { "x-tver-platform-type": "web", Origin: "https://tver.jp", Referer: "https://tver.jp/" } }));
      for (const c of j.result?.contents || []) {
        if (c.type !== "episode") continue;
        const x = c.content || {};
        progs.push({
          id: `t-${x.id}`, source: "tver", platform: "TVer（無料配信）", channel: x.broadcasterName || x.productionProviderName || "TVer",
          title: [x.seriesTitle, x.title].filter(Boolean).join(" "), start: null, end: x.endAt ? new Date(x.endAt * 1000).toISOString() : null,
          dateLabel: x.broadcastDateLabel || "", performers: "", text: [x.title, x.seriesTitle, name].join(" "), url: `https://tver.jp/episodes/${x.id}`,
          searchedFor: name,
        });
      }
    } catch (e) { note(`TVer「${name}」失敗: ${e.message}`); }
    await sleep(500);
  }
  note(`TVer: ${progs.length}件`);
  return progs;
}

// 北海道の地上波（民放）・ABEMA は Gemini のGoogle検索で探す
async function fetchByAISearch(names) {
  if (!GEMINI_KEY) return [];
  const progs = [];
  const today = jstDate(0), last = jstDate(DAYS - 1);
  for (let i = 0; i < names.length; i += 5) {
    const batch = names.slice(i, i + 5);
    const prompt = `今日は${today}（日本時間）です。Google検索で調べて、${today}〜${last}に放送・配信される番組のうち、次の人物が出演するものを探してください: ${batch.join("、")}

対象: 北海道で見られる地上波テレビ（HBC・STV・HTB・UHB・TVh・NHK総合）、ABEMAの無料放送。
（ラジオとTVerは別で調べるので不要）

次の形のJSON配列だけを返してください:
[{"title":"番組名","channel":"放送局（北海道での局名）","platform":"地上波 か ABEMA","start":"YYYY-MM-DDTHH:MM（北海道での放送開始・不明ならnull）","people":["上の人物のうち出演する人"],"url":"確認に使ったページのURL"}]

- 検索で確認できた番組だけ。推測で作らないこと。見つからなければ []。
- 東京の番組が北海道では別の日時・別の局で放送される場合は、北海道の日時と局にすること。`;
    try {
      const arr = extractJSON(await gemini(prompt, { search: true }));
      if (Array.isArray(arr)) {
        for (const x of arr) {
          if (!x?.title) continue;
          progs.push({
            id: `a-${norm(x.title)}-${x.start || ""}`, source: "ai", platform: x.platform || "地上波", channel: x.channel || "",
            title: String(x.title), start: x.start ? (/[+Z]/.test(x.start.slice(10)) ? x.start : x.start + ":00+09:00") : null, end: null,
            performers: (x.people || []).join(" "), text: "", url: x.url || "", aiFound: true,
          });
        }
      }
    } catch (e) { note(`AI番組検索失敗（${batch.join("、")}）: ${e.message}`); }
  }
  note(`AI番組検索: ${progs.length}件`);
  return progs;
}

// ---------------- ニュース ----------------
async function fetchNews(names) {
  const items = [];
  const seen = new Set();
  const since = Date.now() - 3 * 86400e3;
  for (const name of names) {
    try {
      const xml = await fetchText(`https://news.google.com/rss/search?q=${encodeURIComponent(`"${name}" when:3d`)}&hl=ja&gl=JP&ceid=JP:ja`);
      let n = 0;
      for (const it of parseRss(xml)) {
        const t = Date.parse(it.pubDate);
        const key = norm(it.title.replace(/\s-\s[^-]+$/, ""));
        if (!it.title || seen.has(key) || (t && t < since)) continue;
        seen.add(key);
        items.push({ ...it, searchedFor: name, time: t ? new Date(t).toISOString() : null });
        if (++n >= 6) break;
      }
    } catch (e) { note(`ニュース「${name}」失敗: ${e.message}`); }
    await sleep(400);
  }
  note(`ニュース: ${items.length}件`);
  return items;
}

// ---------------- 本体 ----------------
async function main() {
  await fs.mkdir("data", { recursive: true });
  const fav = await readEnc("data/favorites.enc", null);
  if (!fav || !(fav.favorites || []).length) {
    note("好きな人リストがまだありません。ページで登録してください。");
    return;
  }
  // 「名前（メモ）」形式ならメモをAIへのヒントにする
  const hints = {};
  const favorites = [...new Set(fav.favorites.map((raw) => {
    const s = String(raw).trim();
    const m = s.match(/^(.+?)\s*[（(](.+)[）)]\s*$/);
    if (m) { hints[m[1].trim()] = m[2].trim(); return m[1].trim(); }
    return s;
  }).filter(Boolean))];
  const hobbies = [...new Set((fav.hobbies || []).map((s) => String(s).trim()).filter(Boolean))];
  if (!GEMINI_KEY && !CLAUDE_KEY) note("AIのAPIキーがないため、人物ネットワークを作れません（好きな人本人だけで照合します）");

  const cache = await buildNetworkCache(favorites, hints, await readEnc("data/network.enc", {}));
  await writeEnc("data/network.enc", cache);

  const people = buildNetwork(favorites, cache);
  const index = buildIndex(people, hobbies);
  const related = people.filter((p) => !p.isFav);
  const topRelated = related.slice(0, 15).map((p) => p.name);

  const [radiko, nhk, tver, ai] = [await fetchRadiko(), await fetchNHK(), await fetchTVer([...favorites, ...related.slice(0, 10).map((p) => p.name)]), await fetchByAISearch([...favorites, ...related.slice(0, 10).map((p) => p.name)])];

  const programs = [];
  const seen = new Set();
  for (const p of [...radiko, ...nhk, ...tver, ...ai]) {
    if (seen.has(p.id)) continue;
    const m = matchProgram(p, index);
    if (!m) continue;
    seen.add(p.id);
    // 終わった番組は除外（TVerは配信終了日で判定）
    const endT = Date.parse(p.end || "");
    if (endT && endT < Date.now()) continue;
    const { text, performers, ft, stationId, ...rest } = p;
    programs.push({ ...rest, performers: (performers || "").slice(0, 200), summary: (text || "").slice(0, 160), ...m });
  }
  programs.sort((a, b) => b.score - a.score);
  note(`おすすめ番組: ${programs.length}件`);

  const news = (await fetchNews([...favorites, ...topRelated, ...hobbies])).map((n) => {
    const m = matchProgram({ title: n.title, performers: n.searchedFor, text: "" }, index);
    return { ...n, ...(m || { people: [], hobbies: [], score: 0, kind: "discover" }) };
  });
  news.sort((a, b) => b.score - a.score || (b.time || "").localeCompare(a.time || ""));

  await writeEnc("data/results.enc", {
    generatedAt: new Date().toISOString(),
    favorites, hobbies,
    people: people.slice(0, 200),
    programs: programs.slice(0, 400),
    news: news.slice(0, 300),
    log,
  });
  console.log("完了");
}

main().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
