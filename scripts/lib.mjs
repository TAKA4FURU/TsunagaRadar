// 通信を使わない処理（照合・点数・解析）。テストしやすいように分けてある。

export function norm(s) {
  return String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s　・･=＝\-‐－―ー〜~!！?？「」『』（）()【】\[\]"'’”.,、。:：]/g, "");
}
// 長音「ー」を消すと別名と衝突しやすいので、照合キーは長音を残す版も作る
export function normKeepLong(s) {
  return String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s　・･=＝!！?？「」『』（）()【】\[\]"'’”.,、。:：]/g, "");
}

export function decodeEntities(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}
export function stripTags(s) {
  return decodeEntities(decodeEntities(s)).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? m[1] : "";
};
const attr = (head, name) => {
  const m = head.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : "";
};

// radikoの時刻 "20261204050000" → "2026-12-04T05:00:00+09:00"
export function radikoTime(t) {
  if (!/^\d{14}$/.test(t)) return null;
  return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:00+09:00`;
}

export function parseRadikoXml(xml) {
  const out = [];
  const stRe = /<station\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/station>/g;
  let st;
  while ((st = stRe.exec(xml))) {
    const stationId = st[1];
    const body = st[2];
    const stationName = stripTags(tag(body, "name")) || stationId;
    const prRe = /<prog\b([^>]*)>([\s\S]*?)<\/prog>/g;
    let p;
    while ((p = prRe.exec(body))) {
      const head = p[1], inner = p[2];
      out.push({
        stationId, channel: stationName,
        start: radikoTime(attr(head, "ft")), end: radikoTime(attr(head, "to")),
        ft: attr(head, "ft"),
        title: stripTags(tag(inner, "title")),
        performers: stripTags(tag(inner, "pfm")),
        text: stripTags(tag(inner, "desc")) + " " + stripTags(tag(inner, "info")),
        url: stripTags(tag(inner, "url")),
      });
    }
  }
  return out;
}

export function parseRss(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml))) {
    const it = m[1];
    items.push({
      title: stripTags(tag(it, "title")),
      link: stripTags(tag(it, "link")),
      pubDate: stripTags(tag(it, "pubDate")),
      source: stripTags(tag(it, "source")),
    });
  }
  return items;
}

// AIの返答からJSONを取り出す
// AIの返答からJSONを取り出す。前後の説明文や、途中の [注] のような括弧があっても、
// 正しく読めるJSONが見つかるまで候補を順に試す
export function extractJSON(text) {
  if (!text) return null;
  const src = String(text);
  const cands = [];
  for (const m of src.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) cands.push(m[1]);
  const open = src.match(/```(?:json)?\s*([\s\S]*)$/); if (open) cands.push(open[1]); // 閉じの ``` が無い場合
  cands.push(src);
  for (const c of [...cands]) { const fixed = c.replace(/,\s*([\]}])/g, "$1").replace(/\/\/[^\n"]*$/gm, ""); if (fixed !== c) cands.push(fixed); }
  for (const t of cands) {
    try { const v = JSON.parse(t.trim()); if (v && typeof v === "object") return v; } catch {}
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch !== "[" && ch !== "{") continue;
      let depth = 0, inStr = false, esc = false;
      for (let j = i; j < t.length; j++) {
        const c = t[j];
        if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true;
        else if (c === "[" || c === "{") depth++;
        else if (c === "]" || c === "}") {
          if (--depth === 0) {
            try { const v = JSON.parse(t.slice(i, j + 1)); if (v && typeof v === "object" && (Array.isArray(v) ? v.length : Object.keys(v).length)) return v; } catch {}
            break;
          }
        }
      }
    }
  }
  return null;
}

// ---- 人物ネットワーク ----
// nodes[名前] = { claude: {...}, gemini: {...}, hop }
// 2つのAIの答えをまとめる → [{name, aliases, relations, category, strength, sources}]
// 間違うと困る関係。片方のAIしか言っていない場合は検索で事実確認する
export const RISKY = new Set(["血縁", "師弟", "コンビ"]);
export const verifyKey = (self, other, cat) => `${norm(self)}|${norm(other)}|${cat}`;
// verify[キー] は "正しい" などの文字列（古い形式・Claudeが検索なしで判定）か { v, by: "gemini"|"claude" }
// 別名の種類（AIが判定）。照合に使うのは「旧芸名」「愛称」だけ。本名・別人・不明は使わない
export const aliasKey = (person, alias) => `${norm(person)}|${norm(alias)}`;
export const USABLE_ALIAS = new Set(["旧芸名", "愛称"]);
export const verdictOf = (x) => (typeof x === "string" ? x : x?.v);
export const verdictBy = (x) => (typeof x === "string" ? "claude" : x?.by || "claude");

function mergeRelated(c, self, verify = {}) {
  const srcs = [["claude", c?.claude], ["gemini", c?.gemini]].filter(([, v]) => v && typeof v === "object");
  const rel = new Map();
  for (const [src, v] of srcs) {
    for (const r of v.related || []) {
      if (!r || typeof r.name !== "string") continue;
      const keys = [r.name, ...(Array.isArray(r.aliases) ? r.aliases : [])].map(norm).filter(Boolean);
      if (!keys.length || keys.includes(norm(self))) continue;
      // 旧名どうしでも同じ人として扱う
      let e = null;
      for (const k of keys) if (rel.has(k)) { e = rel.get(k); break; }
      if (!e) e = { name: r.name.trim(), aliases: new Set(), relations: [], categories: [], strengths: [], sources: new Set() };
      (r.aliases || []).forEach((a) => typeof a === "string" && a.trim() && e.aliases.add(a.trim()));
      if (r.relation) e.relations.push(String(r.relation));
      if (r.category) e.categories.push(String(r.category));
      e.strengths.push(Math.max(1, Math.min(3, Number(r.strength) || 1)));
      e.sources.add(src);
      for (const k of keys) rel.set(k, e);
    }
  }
  const list = [];
  for (const e of new Set(rel.values())) {
    const cat = e.categories[0] || "";
    if (e.sources.size < 2) {
      const v = verdictOf(verify[verifyKey(self, e.name, cat)]);
      if (v === "誤り") continue;                    // 事実確認で誤り → 使わない
      if (cat === "血縁" && v !== "正しい") continue;  // 血縁は確認が取れるまで出さない
      if (v === "正しい") e.verified = true;
    }
    list.push(e);
  }
  return { srcs, list };
}

// 事実確認がまだの「片方のAIだけが言っている危ない関係」を集める
// 事実確認がまだの関係を集める。
// 対象: 好きな人の直接のつながりは全部、その先（2段目）は危ない関係（血縁・師弟・コンビ）だけ。
// recheck=true なら、検索なしで判定した古い結果も検索で確認し直す
export function unverifiedClaims(nodes = {}, verify = {}, { favorites = [], recheck = false } = {}) {
  const favs = new Set(favorites.map(norm));
  const out = [];
  for (const [self, c] of Object.entries(nodes)) {
    const srcs = [c?.claude, c?.gemini].filter((v) => v && typeof v === "object");
    const isFav = favs.has(norm(self));
    const seen = new Map();
    for (const v of srcs) for (const r of v.related || []) {
      if (!r?.name || !(isFav || RISKY.has(r.category))) continue;
      const k = verifyKey(self, r.name, r.category || "");
      const e = seen.get(k) || { self, other: r.name, cat: r.category || "", relation: r.relation || "", n: 0, key: k, risky: RISKY.has(r.category) };
      e.n++; seen.set(k, e);
    }
    for (const e of seen.values()) {
      if (e.n >= 2) continue;
      if (!(e.key in verify) || (recheck && verdictBy(verify[e.key]) !== "gemini")) out.push(e);
    }
  }
  // 危ない関係を先に確認する
  return out.sort((a, b) => (b.risky ? 1 : 0) - (a.risky ? 1 : 0));
}

export function buildNetwork(favorites, nodes = {}, opts = {}) {
  const verify = opts.verify || {};
  // aliasType が渡されたときは、種類が「旧芸名」「愛称」と判定された別名だけ使う
  const okAlias = (person, a) => !opts.aliasType || USABLE_ALIAS.has(opts.aliasType[aliasKey(person, a)]);
  const favSet = new Map(favorites.map((f) => [norm(f), f]));
  const people = new Map(); // norm → person
  const alias = new Map();  // 旧名 norm → norm
  const key = (name) => { const k = norm(name); return alias.get(k) || k; };
  const get = (name, aliases = []) => {
    let k = key(name);
    if (!k) return null;
    if (!people.has(k)) {
      for (const a of aliases) { const ak = key(a); if (people.has(ak)) { k = ak; break; } }
    }
    if (!people.has(k)) people.set(k, { name: favSet.get(k) || name, aliases: new Set(), isFav: favSet.has(k), links: [], description: "", kind: "" });
    const p = people.get(k);
    for (const a of aliases) { const ak = norm(a); if (ak && ak !== k) { p.aliases.add(a); if (!alias.has(ak)) alias.set(ak, k); } }
    return p;
  };
  const getR = (name, aliases = []) => get(name, aliases.filter((a) => okAlias(name, a)));
  const addInfo = (p, c) => {
    for (const v of [c?.claude, c?.gemini]) {
      if (!v || typeof v !== "object") continue;
      if (!p.description && v.description) p.description = String(v.description);
      if (!p.kind && v.kind) p.kind = String(v.kind);
      // メンバー（コンビ・グループの芸名）はそのまま、別名は種類のチェックを通ったものだけ
      const al = (v.aliases || []).filter((a) => typeof a === "string" && okAlias(p.name, a));
      for (const a of [...al, ...(v.members || [])]) {
        if (typeof a === "string" && norm(a).length >= 2 && norm(a) !== norm(p.name)) { p.aliases.add(a.trim()); if (!alias.has(norm(a))) alias.set(norm(a), norm(p.name)); }
      }
    }
  };
  const linkOf = (e, fav, from, hop) => ({
    fav, from, hop,
    category: [...new Set(e.categories)][0] || "",
    relation: [...new Set(e.relations)].slice(0, 2).join(" / "),
    strength: Math.round((e.strengths.reduce((a, b) => a + b, 0) / e.strengths.length) * 10) / 10,
    confirmed: e.sources.size >= 2 || !!e.verified,
  });

  // 好きな人を先に登録
  for (const fav of favorites) addInfo(get(fav), nodes[fav]);
  // 1段目
  const hop1 = new Map(); // 人 → [好きな人]
  for (const fav of favorites) {
    for (const e of mergeRelated(nodes[fav], fav, verify).list) {
      const o = getR(e.name, [...e.aliases]);
      if (o.name === fav) continue;
      o.links.push(linkOf(e, fav, fav, 1));
      if (!o.isFav) { if (!hop1.has(o)) hop1.set(o, new Set()); hop1.get(o).add(fav); }
    }
  }
  // 2段目（1段目の人にさらに聞いた結果）
  for (const [name, c] of Object.entries(nodes)) {
    if (favSet.has(norm(name)) || c?.hop !== 2) continue;
    const mid = get(name);
    addInfo(mid, c);
    const favsOfMid = hop1.get(mid) || new Set(mid.links.filter((l) => l.hop === 1).map((l) => l.fav));
    for (const e of mergeRelated(c, name, verify).list) {
      const o = getR(e.name, [...e.aliases]);
      if (o === mid || o.isFav) continue;
      for (const fav of favsOfMid) {
        if (o.links.some((l) => l.fav === fav && l.hop === 1)) continue; // 直接つながっているなら1段目を優先
        o.links.push(linkOf(e, fav, mid.name, 2));
      }
    }
  }
  // 手で直した内容（data/prefs.enc の link / person）を反映
  applyEdits(people, favSet, get, key, opts.edits || {});
  // 点数
  const list = [];
  for (const [, p] of people) {
    let score;
    if (p.isFav) score = 10;
    else {
      const favs = new Set(p.links.map((l) => l.fav));
      score = p.links.reduce((a, l) => a + l.strength * (l.confirmed ? 1 : 0.6) * (l.hop === 2 ? 0.35 : 1), 0);
      if (favs.size >= 2) score *= 1 + 0.25 * Math.min(favs.size - 1, 4); // 複数の好きな人とつながる人を優遇
      score = Math.round(Math.min(score, 9) * 10) / 10;
    }
    if (!p.isFav && !p.links.length) continue;
    list.push({ name: p.name, isFav: p.isFav, aliases: [...p.aliases], description: p.description, kind: p.kind, links: p.links, score });
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

// 照合用の索引: [{key, person}]
// 普通の言葉として文章によく出てくるので、別名としては使わない
const GENERIC_WORDS = new Set(["ジャイアント", "ジャンボ", "グレート", "キング", "ビッグ", "ミスター", "ドクター", "マスター", "スーパー", "ザ", "師匠", "先生", "社長", "会長", "名人", "横綱", "大将", "アニキ", "兄貴", "姉さん", "ちゃん", "さん"].map((w) => normKeepLong(w)));

// カタカナ・ひらがなだけの短い名前（「タカシ」「ハライチ」「ヒロシ」など）。AIの判定が必要
export function isShortKana(name) {
  const k = normKeepLong(name);
  return [...k].length <= 5 && /^[\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u.test(k);
}
// nameUse[norm(名前)] = "使う" | "単独" | "使わない"（AIが判定）。判定前の短い名前は使わない
export function buildIndex(people, hobbies = [], nameUse = null) {
  const idx = [];
  const mainNames = new Set(people.map((p) => normKeepLong(p.name))); // 別の人物の名前は別名として使わない
  for (const p of people) {
    const mainKey = normKeepLong(p.name);
    for (const n of [p.name, ...(p.aliases || [])]) {
      const key = normKeepLong(n);
      if ([...key].length < 3) continue; // 2文字以下は誤検出が多いので使わない
      if (n !== p.name && mainKey.includes(key)) continue;
      if (n !== p.name && mainNames.has(key)) continue; // 例: メンバーの別名に入った「蓮見翔」（本人は別にいる） // 名前の一部だけ（例: ジャイアント馬場→ジャイアント）は使わない
      if (GENERIC_WORDS.has(key)) continue;
      let solo = false;
      if (nameUse && isShortKana(n) && !(p.isFav && n === p.name)) {
        const u = nameUse[norm(n)];
        if (u !== "使う" && u !== "単独") continue;
        solo = u === "単独";
      }
      idx.push({ key, word: n, person: p, solo });
    }
  }
  // 「落語＠ラジオ深夜便」= 番組名に「ラジオ深夜便」を含む番組で、「落語」が出てくるときだけ
  const hob = hobbies.map((h) => {
    const m = String(h).match(/^(.+?)\s*[@＠]\s*(.+)$/);
    return m ? { key: normKeepLong(m[1]), inKey: normKeepLong(m[2]), hobby: h, word: m[1].trim() } : { key: normKeepLong(h), hobby: h, word: h };
  }).filter((h) => [...h.key].length >= 2);
  return { idx, hob };
}

// どの言葉が、どこに出てきたか（番組名・出演者・番組説明）と前後の文
function findHit(prog, key, word) {
  const fields = [["番組名", prog.title], ["出演者", prog.performers], ["番組説明", prog.text]];
  for (const [where, raw] of fields) {
    const text = String(raw || "");
    if (!normKeepLong(text).includes(key)) continue;
    let snippet = "";
    const i = text.toLowerCase().indexOf(String(word).toLowerCase());
    if (where === "番組説明") {
      if (i >= 0) snippet = text.slice(Math.max(0, i - 18), i + word.length + 18).trim();
      else { // 空白などの違いで見つからない場合は、文字を順にたどって位置を探す
        const n = normKeepLong(text), j = n.indexOf(key);
        snippet = n.slice(Math.max(0, j - 18), j + key.length + 18);
      }
    }
    return { word, where, snippet };
  }
  return { word, where: "", snippet: "" };
}

// miss = 「人違い」「関係ない」と指定された組み合わせ（"番組名キー|人物名" / "番組名キー|#趣味"）
export function matchProgram(prog, index, miss) {
  const all = normKeepLong([prog.title, prog.performers, prog.text].join(" "));
  const tk = miss && miss.size ? titleKey(prog.title) : "";
  // まず一致した言葉と位置を全部集める
  const occ = [];
  const raw = [prog.title, prog.performers, prog.text].join(" ").normalize("NFKC").toLowerCase();
  const soloOk = (word) => {
    const w = String(word).normalize("NFKC").toLowerCase();
    for (let i = raw.indexOf(w); i >= 0; i = raw.indexOf(w, i + 1)) if (i === 0 || !/[\p{L}\p{N}]/u.test(raw[i - 1])) return true;
    return false;
  };
  for (const e of index.idx) {
    if (!all.includes(e.key)) continue;
    if (e.solo && !soloOk(e.word)) continue;
    for (let i = all.indexOf(e.key); i >= 0; i = all.indexOf(e.key, i + 1)) occ.push({ ...e, s: i, e: i + e.key.length });
  }
  // 別の人のより長い名前の一部として出てきたものは除く（例: 「太田光代」の中の「太田光」）
  const inside = (o) => occ.some((x) => x.person !== o.person && x.key.length > o.key.length && x.s <= o.s && x.e >= o.e);
  const hit = new Map();
  for (const o of occ) {
    const { key, word, person } = o;
    if (hit.has(person.name) || inside(o)) continue;
    if (tk && miss.has(`${tk}|${person.name}`)) continue;
    hit.set(person.name, { person, hit: findHit(prog, key, word || person.name) });
  }
  const titleN = normKeepLong(prog.title);
  const hobHits = index.hob.filter((h) => all.includes(h.key) && (!h.inKey || titleN.includes(h.inKey)) && !(tk && miss.has(`${tk}|#${h.hobby}`)));
  // 「落語＠ラジオ深夜便」で一致したら、同じ番組の普通の「落語」の一致は重ねて出さない
  for (let i = hobHits.length - 1; i >= 0; i--) if (!hobHits[i].inKey && hobHits.some((x) => x.inKey && x.key === hobHits[i].key)) hobHits.splice(i, 1);
  const hobbies = hobHits.map((h) => h.hobby);
  if (!hit.size && !hobbies.length) return null;
  const people = [...hit.values()].map(({ person: p, hit: h }) => ({
    name: p.name, fav: p.isFav, score: p.score, hit: h,
    via: p.isFav ? [] : p.links.slice().sort((a, b) => (a.hop || 1) - (b.hop || 1) || b.strength - a.strength).slice(0, 2).map((l) => ({ fav: l.fav, from: l.from, hop: l.hop || 1, category: l.category, relation: l.relation, confirmed: l.confirmed })),
  }));
  // 番組名で一致した、または「言葉＠番組名」で指定したものは強い一致。説明文だけなら弱い一致
  const hobbyHits = hobHits.map((h) => { const f = findHit(prog, h.key, h.word); return { hobby: h.hobby, ...f, strong: !!h.inKey || f.where === "番組名" }; });
  const score = Math.round((people.reduce((a, p) => a + p.score, 0) + hobbyHits.reduce((a, h) => a + (h.strong ? 4 : 1), 0)) * 10) / 10;
  return { people, hobbies, hobbyHits, score, kind: people.some((p) => p.fav) ? "fav" : "discover" };
}

// 番組名の照合キー（index.html の titleKey と同じ）
export function titleKey(t) {
  return String(t || "").normalize("NFKC").replace(/[【\[（(][^】\]）)]*(再|再放送|ネット|録音|新|終)[^】\]）)]*[】\]）)]/g, "")
    .replace(/[\s　・「」『』!！?？]/g, "").toLowerCase();
}

// edits = { link: {"人|好きな人": {s:"remove"|"edit"|"add"|"none", category, relation, strength}}, person: {名前: {s:"remove"|"none"}} }
function applyEdits(people, favSet, get, key, edits) {
  const linkE = edits.link || {}, personE = edits.person || {};
  const removedP = new Set(Object.entries(personE).filter(([, v]) => v?.s === "remove").map(([k]) => norm(k)));
  for (const [k, v] of Object.entries(linkE)) {
    if (v?.s !== "add") continue;
    const i = k.lastIndexOf("|"), pn = k.slice(0, i), fav = favSet.get(norm(k.slice(i + 1)));
    if (!fav || !pn.trim()) continue;
    const o = get(pn.trim());
    if (o.name === fav) continue;
    if (!o.links.some((l) => l.fav === fav && l.hop === 1)) o.links.push({ fav, from: fav, hop: 1, category: "", relation: "", strength: 2, confirmed: true, manual: true });
  }
  for (const [, p] of people) {
    if (!p.isFav && removedP.has(norm(p.name))) { p.links = []; continue; }
    p.links = p.links.filter((l) => !(l.hop === 2 && removedP.has(norm(l.from))) && !(l.hop === 1 && linkE[`${p.name}|${l.fav}`]?.s === "remove"));
    for (const l of p.links) {
      const v = linkE[`${p.name}|${l.fav}`];
      if (l.hop === 1 && (v?.s === "edit" || v?.s === "add")) {
        if (v.category != null) l.category = v.category;
        if (v.relation != null) l.relation = v.relation;
        if (Number(v.strength)) l.strength = Number(v.strength);
        l.confirmed = true; l.manual = true;
      }
    }
  }
  // 1段目のつながりが消えた人を経由する2段目も消す
  const has1 = (name, fav) => people.get(key(name))?.links.some((l) => l.hop === 1 && l.fav === fav);
  for (const [, p] of people) p.links = p.links.filter((l) => l.hop !== 2 || has1(l.from, l.fav));
}

// [{"i":1,"type":"本名"}, ...] のような返答から、JSONとして読めなくても番号と値を拾う
export function parseIndexed(text, field) {
  const arr = extractJSON(text);
  if (Array.isArray(arr) && arr.length) return arr.map((r) => ({ i: Number(r?.i) || 0, v: String(r?.[field] ?? "") }));
  const out = [];
  const re = new RegExp(`"i"\\s*:\\s*(\\d+)\\s*,\\s*"${field}"\\s*:\\s*"([^"]*)"`, "g");
  for (const m of String(text || "").matchAll(re)) out.push({ i: Number(m[1]), v: m[2] });
  return out;
}
