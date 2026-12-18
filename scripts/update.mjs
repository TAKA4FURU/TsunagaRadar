// 毎朝GitHub Actionsで実行: 人物ネットワーク作成 → 番組・ニュース収集 → 照合 → 暗号化して保存
import fs from "node:fs/promises";
import { encryptJSON, decryptJSON } from "./crypto.mjs";
import { isShortKana, parseIndexed, stripTags, decodeEntities, aliasKey, verdictOf, unverifiedClaims, titleKey, norm, normKeepLong, parseRadikoXml, parseRss, extractJSON, buildNetwork, buildIndex, matchProgram } from "./lib.mjs";

const env = process.env;
const PASS = env.PASSPHRASE;
const GEMINI_KEY = env.GEMINI_API_KEY || "";
const CLAUDE_KEY = env.ANTHROPIC_API_KEY || "";
const NHK_KEY = env.NHK_API_KEY || "";
const GEMINI_MODEL = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const CLAUDE_MODEL = env.CLAUDE_MODEL || "claude-haiku-5-5";
const NETWORK_MAX_AGE_DAYS = 30;
const DAYS = 7;
const TIMEFREE_DAYS = 7; // radikoのタイムフリーで聴ける日数
const UA = "Mozilla/5.0 (TsunagaRadar; personal use)";
const T0 = Date.now();
const NETWORK_DEADLINE = T0 + 18 * 60e3; // つながり作りはここまで（残りは次回に続きから）
const TOTAL_DEADLINE = T0 + 34 * 60e3;   // 全体の目安
const late = (t) => Date.now() > t;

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
let geminiFails = 0;          // 連続失敗の回数
let geminiOff = false;        // 失敗が続いたら、この回はGeminiを使わない
const GEMINI_MODELS = [...new Set([GEMINI_MODEL, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash"])];
const geminiErrors = new Set();
let geminiChain = Promise.resolve();
function gemini(prompt, opts) { // 同時に呼ばれても1つずつ順番に送る
  const p = geminiChain.then(() => geminiOnce(prompt, opts));
  geminiChain = p.catch(() => {});
  return p;
}
async function geminiOnce(prompt, { search = false, json = false } = {}) {
  if (!GEMINI_KEY || geminiOff) return null;
  const body = { contents: [{ role: "user", parts: [{ text: prompt }] }] };
  if (search) body.tools = [{ google_search: {} }];
  else if (json) body.generationConfig = { responseMimeType: "application/json" };
  let lastErr = "";
  for (const model of GEMINI_MODELS) {
    for (let i = 0; i < 2; i++) {
      const wait = 1500 - (Date.now() - geminiLast); // 回数制限に配慮して少し間をあける
      if (wait > 0) await sleep(wait);
      geminiLast = Date.now();
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`;
        const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
        const j = await res.json().catch(() => ({}));
        if (res.ok) {
          geminiFails = 0;
          const parts = j.candidates?.[0]?.content?.parts || [];
          const ans = parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
          return ans.trim() ? ans : parts.map((p) => p.text || "").join("");
        }
        lastErr = `${model} HTTP ${res.status} ${(j.error?.message || "").slice(0, 160)}`;
        geminiErrors.add(lastErr.slice(0, 120));
        if (res.status === 404 || res.status === 400) break; // このモデルは使えない → 次のモデルへ
        if (res.status === 429 && /quota|limit/i.test(j.error?.message || "")) break; // 回数上限 → 次のモデルへ
      } catch (e) { lastErr = `${model} ${e.message}`; }
      await sleep(8000);
    }
  }
  if (++geminiFails >= 3) { geminiOff = true; note(`Geminiが続けて失敗したので、今回はGeminiを使わずに進めます。エラー: ${[...geminiErrors].join(" / ")}`); }
  throw new Error(`Gemini: ${lastErr}`);
}

async function claude(prompt) {
  if (!CLAUDE_KEY) return null;
  for (let i = 0; i < 3; i++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": CLAUDE_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 8000, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(90000),
    });
    if (res.status === 429 || res.status === 529 || res.status >= 500) { await sleep(15000 * (i + 1)); continue; }
    const j = await res.json();
    if (!res.ok) throw new Error(`Claude: ${j.error?.message || res.status}`);
    if (j.stop_reason === "max_tokens") note("  Claudeの返答が長すぎて途中で切れました");
    return (j.content || []).map((c) => c.text || "").join("");
  }
  throw new Error("Claude: 混雑のため応答なし");
}

const NET_VERSION = 2; // 質問内容を変えたら上げる（作り直しになる）
const networkPrompt = (name, hint, count) => `あなたは日本の芸能・お笑い・落語・講談・ラジオ・スポーツ・プロレスに詳しいリサーチャーです。
「${name}」${hint ? `（${hint}）` : ""}について調べ、次の形のJSONだけを返してください（説明文は不要）。

{"kind":"個人 / コンビ・グループ / その他","description":"誰なのか20字以内（同名の人が複数いる場合は最も有名な人と、その旨）","members":["コンビ・グループの場合のメンバーの芸名"],"aliases":["旧芸名・襲名前の名前・よく使われる愛称（本名は入れない）"],"related":[{"name":"人物名（現在の芸名・正式表記）","aliases":["旧芸名・襲名前の名前など"],"category":"師弟","relation":"どういう繋がりか15字以内","strength":3}]}

related には繋がりが深い実在の人物（コンビ・グループ名も可）を${count}件。本人が知られていなくても、少し調べればわかる関係を積極的に入れてください。次の観点を必ず全部確認すること:
- 師弟: 師匠・弟子・兄弟弟子（落語や講談の一門、芸人やレスラーの師匠・付き人時代を含む）
  例）伊集院光 → 三遊亭円楽（6代目、旧名 三遊亭楽太郎。伊集院は元弟子）
- 血縁: 親・子・兄弟姉妹・配偶者・親戚（公表されている事実だけ。名字が同じ・顔が似ている・仲が良いだけで血縁にしないこと）
- コンビ: 相方・元相方・グループのメンバー
- 同期: 養成所・入門・デビューが同期
- ライバル
- 共演: 長年のレギュラー共演者・番組の相棒
- 事務所: 同じ事務所の近い先輩後輩
- 交友: よく知られた親しい友人
category は「師弟 / 血縁 / コンビ / 同期 / ライバル / 共演 / 事務所 / 交友」のどれか1つ。
strength は繋がりの深さ 1〜3（3が最も深い。師弟・血縁・コンビは基本3）。
襲名などで名前が変わった人は、name に現在の名前、aliases に旧名を入れること。
確信が持てない人物は入れないこと。架空の人物や推測は禁止。`;

async function askNetwork(name, hint, count) {
  const [cl, ge] = await Promise.allSettled([
    CLAUDE_KEY ? claude(networkPrompt(name, hint, count)) : Promise.resolve(null),
    // Geminiは検索が必要な作業（番組探し・事実確認）だけに使う。Claudeが無いときだけGeminiで作る
    GEMINI_KEY && !CLAUDE_KEY ? gemini(networkPrompt(name, hint, count), { json: true }) : Promise.resolve(null),
  ]);
  const out = {};
  if (cl.status === "fulfilled" && cl.value) out.claude = extractJSON(cl.value);
  else if (cl.status === "rejected") note(`  Claude失敗（${name}）: ${cl.reason.message}`);
  if (ge.status === "fulfilled" && ge.value) out.gemini = extractJSON(ge.value);
  else if (ge.status === "rejected" && !geminiOff) note(`  Gemini失敗（${name}）: ${ge.reason.message}`);
  return out;
}

// cache = { version, nodes: { 名前: {claude, gemini, builtAt, hint, hop} } }
// 1段目: 好きな人本人に聞く。2段目: 本人と特に深い人（各5人）にも聞いて、その先のつながりを作る
async function buildNetworkCache(favorites, hints, cache) {
  if (!cache || cache.version !== NET_VERSION) cache = { version: NET_VERSION, nodes: {}, verify: {} };
  const nodes = cache.nodes;
  const now = Date.now();
  const isFresh = (c, hint) => c && c.builtAt && now - c.builtAt < NETWORK_MAX_AGE_DAYS * 86400e3 && (c.hint || "") === (hint || "") && (c.claude || c.gemini);

  const run = async (jobs, hop) => {
    let skipped = 0, done = 0;
    const queue = jobs.filter((j) => !isFresh(nodes[j.name], j.hint));
    const worker = async () => {
      while (queue.length) {
        const j = queue.shift();
        if (late(NETWORK_DEADLINE)) { skipped++; continue; }
        const res = await askNetwork(j.name, j.hint, hop === 1 ? 20 : 12);
        if (res.claude || res.gemini) nodes[j.name] = { ...res, builtAt: now, hint: j.hint || "", hop };
        done++;
        await writeEnc("data/network.enc", cache); // 1人ずつ保存（途中で止まっても続きからできる）
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    note(`つながり作り（${hop}段目）: ${done}人分を作成${skipped ? `、${skipped}人分は次回に` : ""}`);
  };

  await run(favorites.map((f) => ({ name: f, hint: hints[f] })), 1);

  // 2段目の対象: 好きな人ごとに、つながりの深い人を上位5人
  const favNorm = new Set(favorites.map(norm));
  const seeds = new Map();
  for (const fav of favorites) {
    const c = nodes[fav]; if (!c) continue;
    const rel = new Map();
    for (const v of [c.claude, c.gemini]) for (const r of v?.related || []) {
      if (!r?.name || favNorm.has(norm(r.name))) continue;
      const k = norm(r.name);
      const e = rel.get(k) || { name: r.name.trim(), score: 0, hint: "" };
      e.score += (Number(r.strength) || 1) + (["師弟", "血縁", "コンビ"].includes(r.category) ? 1 : 0);
      e.hint = `${fav}の${r.category || ""}${r.relation ? "・" + r.relation : ""}`.slice(0, 40);
      rel.set(k, e);
    }
    [...rel.values()].sort((a, b) => b.score - a.score).slice(0, 5).forEach((e) => { if (!seeds.has(norm(e.name))) seeds.set(norm(e.name), e); });
  }
  await run([...seeds.values()].map((e) => ({ name: e.name, hint: nodes[e.name]?.hint ?? e.hint })), 2);

  // 使われなくなった人のデータは削除
  const keep = new Set([...favorites, ...[...seeds.values()].map((e) => e.name)]);
  for (const k of Object.keys(nodes)) if (!keep.has(k)) delete nodes[k];
  return cache;
}

// 片方のAIだけが言っている血縁・師弟・コンビの関係を、検索で事実確認する
async function verifyRisky(cache, favorites) {
  cache.verify ||= {};
  const canSearch = !!GEMINI_KEY && !geminiOff;
  const claims = unverifiedClaims(cache.nodes, cache.verify, { favorites, recheck: canSearch });
  if (!claims.length) return;
  let checked = 0;
  for (let i = 0; i < claims.length; i += 12) {
    if (late(TOTAL_DEADLINE - 16 * 60e3)) break;
    const batch = claims.slice(i, i + 12);
    const lines = batch.map((c, j) => `${j + 1}. 「${c.self}」と「${c.other}」は「${c.cat || "知り合い"}」の関係（${c.relation}）`).join("\n");
    const prompt = `次の人物関係が事実かどうか、Google検索で確認してください。
${lines}

判定:
- 正しい … 公表された事実として確認できる
- 誤り … 事実と異なる（例: 実際は兄弟ではない、師匠が別の人）
- 不明 … 確かな根拠が見つからない
関係の説明が細部まで正確でなくても、2人のあいだにその種類の関係があれば「正しい」。
「血縁」は、実の家族・親戚であることが公表されている場合だけ「正しい」。名字が同じ・似ているだけ、仲が良いだけは「誤り」。
次の形のJSON配列だけを返してください: [{"i":1,"verdict":"正しい"}]`;
    try {
      let text = null, by = "gemini";
      if (GEMINI_KEY && !geminiOff) text = await gemini(prompt, { search: true }).catch((e) => (note(`  Gemini検索失敗: ${e.message}`), null));
      if (!text && CLAUDE_KEY) {
        // 検索なしの判定は、すでにある結果を上書きしない（あとで検索できるときに確認し直す）
        if (batch.every((c) => c.key in cache.verify)) continue;
        text = await claude(prompt); by = "claude";
      }
      const items = parseIndexed(text, "verdict");
      if (!items.length) { note(`  AIの返答を読み取れませんでした: ${String(text || "（空）").replace(/\s+/g, " ").slice(0, 300)}`); continue; }
      for (const r of items) {
        const c = batch[r.i - 1];
        const vd = r.v;
        const v = /誤|違/.test(vd) ? "誤り" : /正し|事実|確認でき/.test(vd) ? "正しい" : /不明|わから|根拠/.test(vd) ? "不明" : "";
        if (c && v) { cache.verify[c.key] = { v, by }; checked++; }
      }
      await writeEnc("data/network.enc", cache);
    } catch (e) { note(`事実確認失敗: ${e.message}`); }
  }
  const bad = Object.values(cache.verify).filter((v) => verdictOf(v) === "誤り").length;
  note(`事実確認: ${checked}件を確認（これまでに誤りと判定 ${bad}件）${claims.length > checked ? `、残り${claims.length - checked}件は次回` : ""}`);
}

// AIが返した別名を「旧芸名 / 愛称 / 本名 / 別人 / 不明」に分類する（本名・別人は照合に使わない）
async function classifyAliases(cache) {
  cache.aliasType ||= {};
  if (!CLAUDE_KEY && !GEMINI_KEY) return;
  const todo = new Map();
  const add = (person, a) => {
    if (typeof a !== "string" || !a.trim() || !person) return;
    const k = aliasKey(person, a);
    if (!(k in cache.aliasType) && !todo.has(k)) todo.set(k, { person, alias: a.trim(), k });
  };
  for (const [self, c] of Object.entries(cache.nodes || {})) {
    for (const v of [c?.claude, c?.gemini]) {
      if (!v || typeof v !== "object") continue;
      (v.aliases || []).forEach((a) => add(self, a));
      for (const r of v.related || []) (r?.aliases || []).forEach((a) => add(r.name, a));
    }
  }
  const list = [...todo.values()];
  let done = 0;
  for (let i = 0; i < list.length; i += 40) {
    if (late(TOTAL_DEADLINE - 18 * 60e3)) break;
    const batch = list.slice(i, i + 40);
    const prompt = `次の「人物」と、その人の「別名」として挙げられた名前について、別名の種類を判定してください。
${batch.map((b, j) => `${j + 1}. 人物「${b.person}」／別名「${b.alias}」`).join("\n")}

種類:
- 旧芸名 … 以前の芸名・襲名前の名前・旧グループ名
- 愛称 … 広く使われているニックネーム・略称
- 本名 … その人（またはグループのメンバー）の本名
- 別人 … 実際は別の人物の名前（弟子・師匠・相方など）
- 不明 … 判断できない
次の形のJSON配列だけを返してください: [{"i":1,"type":"旧芸名"}]`;
    try {
      const text = CLAUDE_KEY ? await claude(prompt) : await gemini(prompt, { json: true });
      const items = parseIndexed(text, "type");
      if (!items.length) { note(`  AIの返答を読み取れませんでした: ${String(text || "（空）").replace(/\s+/g, " ").slice(0, 300)}`); continue; }
      for (const r of items) {
        const b = batch[r.i - 1];
        const ty = r.v;
        const type = /本名/.test(ty) ? "本名" : /別人|別の人/.test(ty) ? "別人" : /旧|襲名|前の/.test(ty) ? "旧芸名" : /愛称|略称|ニックネーム|通称/.test(ty) ? "愛称" : /不明|わから/.test(ty) ? "不明" : "";
        if (b && type) { cache.aliasType[b.k] = type; done++; }
      }
      await writeEnc("data/network.enc", cache);
    } catch (e) { note(`別名の判定失敗: ${e.message}`); }
  }
  const t = Object.values(cache.aliasType);
  note(`別名の判定: ${done}件（使う ${t.filter((x) => x === "旧芸名" || x === "愛称").length}件・本名 ${t.filter((x) => x === "本名").length}件・別人 ${t.filter((x) => x === "別人").length}件）${list.length > done ? `、残り${list.length - done}件は次回` : ""}`);
}

// カタカナ・ひらがなだけの短い名前を「使う / 単独 / 使わない」に分類する
//   使う … ハライチ、ハナコ など、その名前だけで特定できる
//   単独 … ヒロシ、たけし など。芸名だが普通の名前ともぶつかる → 前に文字がくっついていないときだけ一致
//   使わない … タカシ など。名字が抜けていて誰かわからない
async function classifyShortNames(cache, favorites) {
  cache.nameUse ||= {};
  if (!CLAUDE_KEY && !GEMINI_KEY) return;
  const favSet = new Set(favorites.map(norm));
  const todo = new Map();
  const add = (name, ctx) => {
    if (typeof name !== "string" || !isShortKana(name) || favSet.has(norm(name))) return;
    const k = norm(name);
    if (!(k in cache.nameUse) && !todo.has(k)) todo.set(k, { name: name.trim(), ctx, k });
  };
  for (const [self, c] of Object.entries(cache.nodes || {})) {
    for (const v of [c?.claude, c?.gemini]) {
      if (!v || typeof v !== "object") continue;
      (v.aliases || []).forEach((a) => add(a, `${self}の別名`));
      (v.members || []).forEach((a) => add(a, `${self}のメンバー`));
      for (const r of v.related || []) {
        add(r?.name, `${self}の${r?.category || "関係者"}（${r?.relation || ""}）`);
        (r?.aliases || []).forEach((a) => add(a, `${r?.name}の別名`));
      }
    }
  }
  const list = [...todo.values()];
  let done = 0;
  for (let i = 0; i < list.length; i += 40) {
    if (late(TOTAL_DEADLINE - 18 * 60e3)) break;
    const batch = list.slice(i, i + 40);
    const prompt = `番組表やニュースの文章からこの人物を探すとき、次の短い名前を使ってよいか判定してください。
${batch.map((b, j) => `${j + 1}. 「${b.name}」（${b.ctx}）`).join("\n")}

判定:
- 使う … その名前だけで特定の芸能人・グループだとわかる（例: ハライチ、ハナコ、ナイツ）
- 単独 … 芸名だが、普通の下の名前や言葉ともぶつかる（例: ヒロシ、たけし）
- 使わない … 名字が抜けた不完全な名前などで、誰かわからない（例: 漫画家の「タカシ」）
次の形のJSON配列だけを返してください: [{"i":1,"use":"使う"}]`;
    try {
      const text = CLAUDE_KEY ? await claude(prompt) : await gemini(prompt, { json: true });
      const items = parseIndexed(text, "use");
      if (!items.length) { note(`  AIの返答を読み取れませんでした: ${String(text || "（空）").replace(/\s+/g, " ").slice(0, 300)}`); continue; }
      for (const r of items) {
        const b = batch[r.i - 1];
        const u = /使わない|不/.test(r.v) ? "使わない" : /単独/.test(r.v) ? "単独" : /使う/.test(r.v) ? "使う" : "";
        if (b && u) { cache.nameUse[b.k] = u; done++; }
      }
      await writeEnc("data/network.enc", cache);
    } catch (e) { note(`短い名前の判定失敗: ${e.message}`); }
  }
  const t = Object.values(cache.nameUse);
  note(`短い名前の判定: ${done}件（使う ${t.filter((x) => x === "使う").length}・単独 ${t.filter((x) => x === "単独").length}・使わない ${t.filter((x) => x === "使わない").length}）${list.length > done ? `、残り${list.length - done}件は次回` : ""}`);
}

// ---------------- 番組 ----------------
// radiko: 全国47エリア（エリアフリー会員なので全局聴ける）。北海道の局には印をつける
async function fetchRadiko() {
  const progs = [];
  const seen = new Set();
  const hokkaido = new Set();
  const jobs = [];
  // 今日から先7日（これから）＋過去7日（タイムフリーで聴ける分）
  for (let a = 1; a <= 47; a++) for (let d = -TIMEFREE_DAYS; d < DAYS; d++) jobs.push([`JP${a}`, jstDate(d).replace(/-/g, "")]);
  let fail = 0;
  const worker = async () => {
    while (jobs.length) {
      if (late(TOTAL_DEADLINE - 10 * 60e3) || (fail >= 10 && !progs.length)) { jobs.length = 0; note("radiko: 時間切れか接続できないため途中で終了"); break; }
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
  await Promise.all([worker(), worker(), worker(), worker(), worker()]);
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
  const H = { headers: { "x-tver-platform-type": "web", Origin: "https://tver.jp", Referer: "https://tver.jp/" } };
  const found = new Map(); // id → 番組
  for (const name of names) {
    try {
      const url = `https://platform-api.tver.jp/service/api/v1/callKeywordSearch?platform_uid=${uid}&platform_token=${token}&keyword=${encodeURIComponent(name)}`;
      const j = JSON.parse(await fetchText(url, H));
      const series = new Set();
      for (const c of j.result?.contents || []) {
        if (c.type !== "episode") continue;
        const x = c.content || {};
        const sTitle = x.seriesTitle || x.title || "";
        // 1人あたり最大10シリーズまで（同じシリーズの話は番組名が同じになり、1枚にまとまる）
        if (!series.has(sTitle)) { if (series.size >= 10) continue; series.add(sTitle); }
        if (found.has(x.id)) continue;
        found.set(x.id, {
          id: `t-${x.id}`, tverId: x.id, source: "tver", platform: "TVer（無料配信）", channel: x.broadcasterName || x.productionProviderName || "TVer",
          title: sTitle, episode: x.seriesTitle ? x.title || "" : "", start: null, end: x.endAt ? new Date(x.endAt * 1000).toISOString() : null,
          dateLabel: x.broadcastDateLabel || "", performers: "", text: "", url: `https://tver.jp/episodes/${x.id}`,
        });
      }
    } catch (e) { note(`TVer「${name}」失敗: ${e.message}`); }
    await sleep(400);
  }
  // TVerの検索はあいまいなので、検索結果だけでは出演とみなさない。
  // 番組の説明文を取ってきて、実際に書かれている名前で照合する（取れなければ番組名・話の題名だけで照合）
  let ok = 0, ng = 0;
  for (const p of found.values()) {
    if (late(TOTAL_DEADLINE - 7 * 60e3)) break;
    let desc = "";
    for (const u of [`https://statics.tver.jp/content/episode/${p.tverId}.json`, `https://platform-api.tver.jp/service/api/v1/callEpisode/${p.tverId}?platform_uid=${uid}&platform_token=${token}`]) {
      try {
        const j = JSON.parse(await fetchText(u, H, 1));
        const strs = [];
        const walk = (v, k) => { if (typeof v === "string" && /description|title|cast|performer|caption|note/i.test(k || "")) strs.push(v); else if (v && typeof v === "object") for (const [kk, vv] of Object.entries(v)) walk(vv, kk); };
        walk(j);
        desc = strs.join(" ");
        if (desc) break;
      } catch {}
    }
    desc ? ok++ : ng++;
    p.text = desc;
    await sleep(250);
  }
  note(`TVer: ${found.size}件（説明文あり ${ok}件・なし ${ng}件）`);
  return [...found.values()];
}

// ---------------- Gガイド（bangumi.org）北海道の地上波 ----------------
// ※このサイトの利用規約は、承諾のない自動収集を禁じています。ユーザーの判断で利用し、
//   負担をかけないよう「1日1回・北海道の7日分の一覧＋一致した番組の詳細（最大60件）・間隔をあける」にとどめています。
const BANGUMI_STATIONS = [
  [/NHK\s*総合/, "NHK総合（札幌）"], [/Eテレ/, "NHK Eテレ"], [/HBC|北海道放送/, "HBC北海道放送"], [/札幌テレビ|STV/, "STV札幌テレビ"],
  [/HTB|北海道テレビ/, "HTB北海道テレビ"], [/北海道文化放送|UHB/, "UHB北海道文化放送"], [/TVh|テレビ北海道/, "TVhテレビ北海道"],
];
// Gガイドの定型文（サイト案内・「ご利用の地域」の一覧）を説明文から取り除く
function cleanBangumiText(text) {
  return String(text)
    .replace(/[^\s]*番組表\.Gガイド[\s\S]*?(?=ご利用の地域|$)/g, " ")
    .replace(/ご利用の地域[\s\S]*$/, "")
    .replace(/Creation Date[\s\S]*?-->/g, " ")
    .replace(/\s+/g, " ").replace(/\s*[-|｜]\s*$/, "").trim();
}
function bangumiTime(text, ymd) {
  const t = String(text).normalize("NFKC");
  let y = +ymd.slice(0, 4), mo = +ymd.slice(4, 6), d = +ymd.slice(6, 8), h1, m1, h2, m2;
  const full = t.match(/(\d{1,2})月(\d{1,2})日[^\d]{0,10}(\d{1,2}):(\d{2})\s*[〜~\-ー－]\s*(\d{1,2}):(\d{2})/);
  const short = t.match(/(\d{1,2}):(\d{2})\s*[〜~\-ー－]\s*(\d{1,2}):(\d{2})/);
  if (full) { mo = +full[1]; d = +full[2]; [h1, m1, h2, m2] = full.slice(3).map(Number); if (mo < +ymd.slice(4, 6) - 6) y++; }
  else if (short) [h1, m1, h2, m2] = short.slice(1).map(Number);
  else return null;
  const base = Date.UTC(y, mo - 1, d) - 9 * 3600e3; // 日本時間の0時
  const s = base + (h1 * 60 + m1) * 60e3;
  let e = base + (h2 * 60 + m2) * 60e3; if (e <= s) e += 86400e3;
  return { start: new Date(s).toISOString(), end: new Date(e).toISOString() };
}
async function fetchBangumi(index, miss) {
  const seen = new Set(), cand = [];
  const pageOpts = { headers: { "Accept-Language": "ja" } };
  for (let d = 0; d < DAYS; d++) {
    if (late(TOTAL_DEADLINE - 9 * 60e3)) break;
    const ymd = jstDate(d).replace(/-/g, "");
    let html;
    try { html = await fetchText(`https://bangumi.org/epg/td?broad_cast_date=${ymd}&ggm_group_id=1`, pageOpts); }
    catch (e) { note(`Gガイド ${ymd} 取得失敗: ${e.message}`); await sleep(2000); continue; }
    const links = [...html.matchAll(/href="(?:https?:\/\/bangumi\.org)?(\/tv_events\/[A-Za-z0-9_\-]+)[^"]*"/g)];
    if (!links.length) { note(`Gガイド ${ymd}: 番組を読み取れませんでした: ${stripTags(html).slice(0, 150)}`); await sleep(2000); continue; }
    for (let i = 0; i < links.length; i++) {
      const id = links[i][1];
      if (seen.has(id)) continue;
      seen.add(id);
      const from = Math.max(0, html.lastIndexOf("<", links[i].index));
      const to = Math.min(i + 1 < links.length ? html.lastIndexOf("<", links[i + 1].index) : html.length, from + 3000);
      const text = stripTags(html.slice(from, to));
      const m = matchProgram({ title: "", performers: "", text }, index, miss);
      if (m) cand.push({ id, ymd, text, score: m.score });
    }
    await sleep(2000);
  }
  note(`Gガイド: 一覧 ${seen.size}番組、一致 ${cand.length}件`);
  const progs = [];
  let warned = 0;
  for (const c of cand.sort((a, b) => b.score - a.score).slice(0, 60)) {
    if (late(TOTAL_DEADLINE - 6 * 60e3)) break;
    try {
      const html = await fetchText(`https://bangumi.org${c.id}?overwrite_area=10`, pageOpts);
      const meta = (n) => decodeEntities((html.match(new RegExp(`<meta[^>]+(?:property|name)="${n}"[^>]+content="([^"]*)"`)) || [])[1] || "");
      let title = meta("og:title") || stripTags((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || "") || stripTags((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
      title = title.replace(/\s*[|｜]\s*(Gガイド|番組表|bangumi).*$/i, "").trim();
      const body = stripTags(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " "));
      const at = Math.max(0, body.indexOf(title.slice(0, 10)));
      const near = body.slice(at, at + 4000);
      const tm = bangumiTime(near, c.ymd) || bangumiTime(c.text, c.ymd);
      const st = BANGUMI_STATIONS.find(([re]) => re.test(near.slice(0, 600))) || BANGUMI_STATIONS.find(([re]) => re.test(c.text))
        || BANGUMI_STATIONS.find(([re]) => re.test([title, meta("og:title"), meta("og:description")].join(" ")));
      if (!title || !tm) { if (warned++ < 3) note(`  Gガイド詳細を読み取れませんでした（${c.id}）: ${near.slice(0, 120)}`); continue; }
      progs.push({
        id: "b-" + c.id.split("/").pop(), source: "bangumi", platform: "地上波（北海道）", channel: st ? st[1] : "局名未確認（北海道の地上波）",
        title, start: tm.start, end: tm.end, performers: "", text: cleanBangumiText([meta("og:description") || meta("description"), near.slice(0, 1500)].join(" ")),
        url: `https://bangumi.org${c.id}?overwrite_area=10`,
      });
    } catch (e) { note(`Gガイド詳細 取得失敗: ${e.message}`); }
    await sleep(1500);
  }
  note(`Gガイド: ${progs.length}番組の詳細を取得`);
  return progs;
}

// AIが返した日時（形式がまちまち）を日本時間のISO形式にそろえる。読めなければ null
function toJstIso(v) {
  if (!v || typeof v !== "string") return null;
  let t = v.trim().normalize("NFKC");
  const m = t.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T]+(\d{1,2})[:時](\d{2})?)?/);
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0"] = m;
  if (/[+-]\d{2}:?\d{2}$|Z$/.test(t)) { const ms = Date.parse(t); if (!isNaN(ms)) return new Date(ms).toISOString(); }
  const iso = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(mi || "0").padStart(2, "0")}:00+09:00`;
  return isNaN(Date.parse(iso)) ? null : iso;
}

// 北海道の地上波（民放）・ABEMA は Gemini のGoogle検索で探す
async function fetchByAISearch(favs, others = []) {
  if (!GEMINI_KEY) return [];
  const progs = [];
  const today = jstDate(0), last = jstDate(DAYS - 1);
  const batches = [];
  for (const n of favs) batches.push([n]);                      // 好きな人は1人ずつ（見落としを減らす）
  for (let i = 0; i < others.length; i += 2) batches.push(others.slice(i, i + 2));
  for (const batch of batches) {
    if (late(TOTAL_DEADLINE - 2 * 60e3)) break;
    const prompt = `今日は${today}（日本時間）です。Google検索で調べて、${today}〜${last}に放送・配信される番組のうち、次の人物が出演するものを探してください: ${batch.join("、")}

対象: 北海道で見られる地上波テレビ（HBC・STV・HTB・UHB・TVh・NHK総合）、ABEMAの無料放送。
（ラジオとTVerは別で調べるので不要）

次の形のJSON配列だけを返してください:
[{"title":"番組名","channel":"放送局（北海道での局名）","platform":"地上波 か ABEMA","start":"YYYY-MM-DDTHH:MM（北海道での放送開始・不明ならnull）","people":["上の人物のうち出演する人"],"url":"確認に使ったページのURL"}]

- 検索で確認できた番組だけ。推測で作らないこと。見つからなければ []。
- 東京の番組が北海道では別の日時・別の局で放送される場合は、北海道の日時と局にすること。`;
    try {
      const text = await gemini(prompt, { search: true });
      const arr = extractJSON(text);
      if (!Array.isArray(arr) && !/\[\s*\]/.test(String(text || ""))) note(`  AI番組検索の返答を読み取れませんでした（${batch.join("、")}）: ${String(text || "").replace(/\s+/g, " ").slice(0, 120)}`);
      if (Array.isArray(arr)) {
        for (const x of arr) {
          if (!x?.title) continue;
          progs.push({
            id: `a-${norm(x.title)}-${x.start || ""}`, source: "ai", platform: x.platform || "地上波", channel: x.channel || "",
            title: String(x.title), start: toJstIso(x.start), end: null,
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

// ---------------- 今日のイチオシ3本 ----------------
// 「知らないけど面白そう」を優先: 好きな人の冠番組（番組名に名前が入る＝たぶん知っている）や、📌いつも聴いてる・ゴミ箱の番組は除く
async function makePicks(shows, prefs, people) {
  if (!CLAUDE_KEY && !GEMINI_KEY) return [];
  const st = (k) => prefs?.items?.prog?.[k]?.s || "none";
  const favNames = people.filter((p) => p.isFav).flatMap((p) => [p.name, ...(p.aliases || [])]).map(normKeepLong).filter((k) => [...k].length >= 3);
  const now = Date.now();
  const inWindow = (g) => [g, ...(g.airings || [])].some((a) => { const t = Date.parse(a.start || ""); return !t || (t > now - 6 * 86400e3 && t < now + 3 * 86400e3); });
  const cands = [];
  for (const g of shows) {
    const k = titleKey(g.title);
    if (st(k) !== "none" || !inWindow(g)) continue;
    if (prefs?.items?.pickhide?.[k]?.s === "hide") continue; // 「イチオシから外す」にした番組
    if (Object.entries(prefs?.items?.save || {}).some(([sk, v]) => v.s === "save" && sk.startsWith(`prog:${k}|`))) continue; // 🔖あとでに保存済み
    const titleN = normKeepLong(g.title);
    if (favNames.some((f) => titleN.includes(f))) continue; // 好きな人の冠番組は「もう知っている」とみなす
    const appear = (g.people || []).filter((x) => !x.hit || x.hit.where === "番組名" || x.hit.where === "出演者" || g.source === "tver" || g.aiFound);
    const strong = (g.hobbyHits || []).filter((h) => h.strong);
    if (!appear.length && !strong.length) continue;
    const guest = /ゲスト|迎え|登場|出演/.test(g.summary || "") ? 4 : 0;
    const score = appear.reduce((a, x) => a + (x.score || 0), 0) + strong.length * 3 + guest;
    cands.push({ g, k, score, appear });
  }
  cands.sort((a, b) => b.score - a.score);
  const top = cands.slice(0, 14);
  if (!top.length) return [];
  const lines = top.map((c, i) => {
    const who = c.appear.map((x) => x.fav ? `${x.name}（好きな人）` : `${x.name}（${(x.via || [])[0] ? `${x.via[0].fav}の${x.via[0].category || "つながり"}` : "つながり"}）`).join("、");
    return `${i + 1}. 「${c.g.title}」${c.g.channel || ""}／出演: ${who || "なし"}${(c.g.hobbies || []).length ? `／ジャンル: ${c.g.hobbies.join("、")}` : ""}／説明: ${(c.g.summary || "").slice(0, 120)}`;
  }).join("\n");
  const prompt = `ユーザーは「まだ知らない面白い番組」を探しています。次の候補から、ユーザーが新しく発見して楽しめそうな番組を、おすすめ順に6本選び、それぞれ「なぜ面白そうか」を35字以内の日本語で書いてください。
同じような番組ばかりにならないように、なるべく違う人・違う種類から選んでください。
${lines}

次の形のJSON配列だけを返してください: [{"i":1,"reason":"…"}]`;
  const text = CLAUDE_KEY ? await claude(prompt) : await gemini(prompt, { json: true });
  const arr = extractJSON(text);
  const out = [];
  if (Array.isArray(arr)) for (const r of arr) {
    const c = top[(Number(r?.i) || 0) - 1];
    if (c && !out.some((o) => o.key === c.k)) out.push({ key: c.k, title: c.g.title, reason: String(r.reason || "").slice(0, 60) });
    if (out.length >= 6) break; // 上位3本を表示し、残りは「イチオシから外す」ときの予備
  }
  note(`今日のイチオシ: ${out.map((o) => o.title).join("、") || "なし"}`);
  return out;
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

  await classifyAliases(cache);
  await classifyShortNames(cache, favorites);
  await verifyRisky(cache, favorites);
  const prefs = await readEnc("data/prefs.enc", null).catch(() => null);
  const people = buildNetwork(favorites, cache.nodes, { verify: cache.verify || {}, aliasType: cache.aliasType || {}, edits: { link: prefs?.items?.link || {}, person: prefs?.items?.person || {} } });
  const index = buildIndex(people, hobbies, cache.nameUse || {});
  const miss = new Set(Object.entries(prefs?.items?.miss || {}).filter(([, v]) => v.s === "miss").map(([k]) => k));
  const related = people.filter((p) => !p.isFav);
  const topRelated = related.slice(0, 15).map((p) => p.name);

  const searchNames = [...favorites, ...related.slice(0, 10).map((p) => p.name)];
  const radiko = await fetchRadiko();
  const nhk = await fetchNHK();
  const bangumi = await fetchBangumi(index, miss).catch((e) => (note(`Gガイド失敗: ${e.message}`), []));
  const tver = late(TOTAL_DEADLINE - 6 * 60e3) ? [] : await fetchTVer(searchNames);
  const ai = late(TOTAL_DEADLINE - 4 * 60e3) ? (note("時間の都合でAI番組検索は省略"), []) : await fetchByAISearch(favorites, related.slice(0, 10).map((p) => p.name));

  const programs = [];
  const seen = new Set();
  for (const p of [...radiko, ...nhk, ...bangumi, ...tver, ...ai]) {
    if (seen.has(p.id)) continue;
    const m = matchProgram(p, index, miss);
    if (!m) continue;
    seen.add(p.id);
    // 終わった番組は除外（TVerは配信終了日で判定）。radikoはタイムフリーで聴ける期間（放送から7日）は残す
    const endT = Date.parse(p.end || ""), startT = Date.parse(p.start || "");
    if (endT && endT < Date.now()) {
      const timefree = p.source === "radiko" && startT && startT > Date.now() - TIMEFREE_DAYS * 86400e3 + 30 * 60e3;
      if (!timefree) continue;
    }
    const { text, performers, ...rest } = p;
    programs.push({ ...rest, performers: (performers || "").slice(0, 200), summary: (text || "").slice(0, 160), ...m });
  }
  // 「二度と表示しない」にした番組・ニュースは除く
  const blocked = (type) => new Set(Object.entries(prefs?.items?.[type] || {}).filter(([, v]) => v.s === "block").map(([k]) => k));
  const bProg = blocked("prog"), bNews = blocked("news");
  for (let i = programs.length - 1; i >= 0; i--) if (bProg.has(titleKey(programs[i].title))) programs.splice(i, 1);
  // 同じ番組名の放送は1つにまとめ、ほかの局・時間は小さな情報（airings）として持つ
  const byTitle = new Map();
  for (const p of programs.sort((a, b) => (a.start || "9").localeCompare(b.start || "9"))) {
    const k = titleKey(p.title) || p.id;
    if (!byTitle.has(k)) byTitle.set(k, { ...p, airings: [] });
    else {
      const g = byTitle.get(k);
      g.airings.push({ channel: p.channel, stationId: p.stationId, ft: p.ft, start: p.start, end: p.end, local: p.local, url: p.url, platform: p.platform, source: p.source, dateLabel: p.dateLabel, episode: p.episode });
      if (p.score > g.score) g.score = p.score;
    }
  }
  // 好きな人・趣味の番組は必ず残し、残りの枠を「つながり」の番組で点数順に埋める
  const shows = [...byTitle.values()];
  // TVerは検索結果に出演の確かな情報が無いので「必ず残す」には入れない（空きがあれば残す）
  const must = shows.filter((g) => g.source !== "tver" && (g.people.some((x) => x.fav) || (g.hobbyHits || []).some((h) => h.strong))).sort((a, b) => b.score - a.score);
  const rest = shows.filter((g) => !must.includes(g)).sort((a, b) => b.score - a.score);
  const MAX_SHOWS = 1500;
  const keptShows = [...must.slice(0, MAX_SHOWS), ...rest.slice(0, Math.max(0, MAX_SHOWS - must.length))];
  note(`おすすめ番組: ${programs.length}放送・${shows.length}番組（保存 ${keptShows.length}番組、うち好きな人・趣味 ${Math.min(must.length, MAX_SHOWS)}番組）`);

  const news = (await fetchNews([...favorites, ...topRelated, ...hobbies.filter((h) => !/[@＠]/.test(h))])).map((n) => {
    const m = matchProgram({ title: n.title, performers: n.searchedFor, text: "" }, index, miss);
    return { ...n, ...(m || { people: [], hobbies: [], score: 0, kind: "discover" }) };
  });
  for (let i = news.length - 1; i >= 0; i--) if (bNews.has(news[i].link)) news.splice(i, 1);
  news.sort((a, b) => b.score - a.score || (b.time || "").localeCompare(a.time || ""));

  const picks = await makePicks(keptShows, prefs, people).catch((e) => (note(`イチオシ選び失敗: ${e.message}`), []));

  await writeEnc("data/results.enc", {
    generatedAt: new Date().toISOString(),
    favorites, hobbies,
    people: people.slice(0, 600),
    programs: keptShows,
    picks,
    news: news.slice(0, 300),
    log,
  });
  console.log("完了");
}

main().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
