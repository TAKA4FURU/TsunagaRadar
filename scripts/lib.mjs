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
export function extractJSON(text) {
  if (!text) return null;
  let t = String(text).replace(/```json|```/g, "");
  const firstObj = t.indexOf("{"), firstArr = t.indexOf("[");
  let start = -1, close = "";
  if (firstArr >= 0 && (firstObj < 0 || firstArr < firstObj)) { start = firstArr; close = "]"; }
  else if (firstObj >= 0) { start = firstObj; close = "}"; }
  if (start < 0) return null;
  const end = t.lastIndexOf(close);
  if (end <= start) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch { return null; }
}

// ---- 人物ネットワーク ----
// cache[fav] = { claude: {...}, gemini: {...}, builtAt }
export function buildNetwork(favorites, cache) {
  const favSet = new Map(favorites.map((f) => [norm(f), f]));
  const people = new Map(); // norm → {name, aliases:Set, isFav, links:[]}
  const get = (name) => {
    const k = norm(name);
    if (!k) return null;
    if (favSet.has(k)) name = favSet.get(k);
    if (!people.has(k)) people.set(k, { name, aliases: new Set(), isFav: favSet.has(k), links: [], description: "", kind: "" });
    return people.get(k);
  };
  for (const fav of favorites) {
    const node = get(fav);
    const c = cache[fav] || {};
    const srcs = [["claude", c.claude], ["gemini", c.gemini]].filter(([, v]) => v && typeof v === "object");
    for (const [, v] of srcs) {
      if (!node.description && v.description) node.description = String(v.description);
      if (!node.kind && v.kind) node.kind = String(v.kind);
      for (const a of [...(v.aliases || []), ...(v.members || [])]) {
        if (typeof a === "string" && norm(a).length >= 2 && norm(a) !== norm(fav)) node.aliases.add(a.trim());
      }
    }
    // 関係者の統合
    const rel = new Map(); // norm → {name, relations:[], strengths:[], sources:Set}
    for (const [src, v] of srcs) {
      for (const r of v.related || []) {
        if (!r || typeof r.name !== "string") continue;
        const k = norm(r.name);
        if (!k || k === norm(fav)) continue;
        if (!rel.has(k)) rel.set(k, { name: r.name.trim(), relations: [], strengths: [], sources: new Set() });
        const e = rel.get(k);
        if (r.relation) e.relations.push(String(r.relation));
        e.strengths.push(Math.max(1, Math.min(3, Number(r.strength) || 1)));
        e.sources.add(src);
      }
    }
    for (const [, e] of rel) {
      const other = get(e.name);
      const strength = e.strengths.reduce((a, b) => a + b, 0) / e.strengths.length;
      other.links.push({
        fav, relation: [...new Set(e.relations)].slice(0, 2).join(" / "),
        strength: Math.round(strength * 10) / 10,
        confirmed: e.sources.size >= 2,
        sources: [...e.sources],
      });
    }
  }
  // 点数
  const list = [];
  for (const [, p] of people) {
    let score;
    if (p.isFav) score = 10;
    else {
      const favs = new Set(p.links.map((l) => l.fav));
      score = p.links.reduce((a, l) => a + l.strength * (l.confirmed ? 1 : 0.5), 0);
      if (favs.size >= 2) score *= 1 + 0.25 * (favs.size - 1); // 複数の好きな人とつながる人を優遇
      score = Math.round(Math.min(score, 9) * 10) / 10;
    }
    list.push({ name: p.name, isFav: p.isFav, aliases: [...p.aliases], description: p.description, kind: p.kind, links: p.links, score });
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

// 照合用の索引: [{key, person}]
export function buildIndex(people, hobbies = []) {
  const idx = [];
  for (const p of people) {
    for (const n of [p.name, ...(p.aliases || [])]) {
      const key = normKeepLong(n);
      if ([...key].length < 3) continue; // 2文字以下は誤検出が多いので使わない
      idx.push({ key, person: p });
    }
  }
  const hob = hobbies.map((h) => ({ key: normKeepLong(h), hobby: h })).filter((h) => [...h.key].length >= 2);
  return { idx, hob };
}

export function matchProgram(prog, index) {
  const all = normKeepLong([prog.title, prog.performers, prog.text].join(" "));
  const hit = new Map();
  for (const { key, person } of index.idx) {
    if (all.includes(key) && !hit.has(person.name)) hit.set(person.name, person);
  }
  const hobbies = index.hob.filter((h) => all.includes(h.key)).map((h) => h.hobby);
  if (!hit.size && !hobbies.length) return null;
  const people = [...hit.values()].map((p) => ({
    name: p.name, fav: p.isFav, score: p.score,
    via: p.isFav ? [] : p.links.slice().sort((a, b) => b.strength - a.strength).slice(0, 2).map((l) => ({ fav: l.fav, relation: l.relation, confirmed: l.confirmed })),
  }));
  const score = Math.round((people.reduce((a, p) => a + p.score, 0) + hobbies.length * 4) * 10) / 10;
  return { people, hobbies, score, kind: people.some((p) => p.fav) ? "fav" : "discover" };
}
