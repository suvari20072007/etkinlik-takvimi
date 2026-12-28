// events.json dosyasını günceller. Kaynaklar: etkinlikrehber.com açık API'si, etkinlik.io RSS'i, manual.json.
// Çalıştırmak: node update-events.mjs   (Node 20+, ek paket gerekmez)
import { readFile, writeFile } from "node:fs/promises";

const HERE = new URL("./", import.meta.url);
// ad: [etkinlikrehber kodu, etkinlik.io RSS şehir numarası]
const CITIES = {
  "Gaziantep": ["gaziantep", 33],
  "Adana": ["adana", 1],
  "Adıyaman": ["adiyaman", 2],
  "Hatay": ["hatay", 37],
  "Kahramanmaraş": ["kahramanmaras", 42],
  "Kilis": ["kilis", 51],
  "Osmaniye": ["osmaniye", 64],
  "Şanlıurfa": ["sanliurfa", 71],
};
const GENERIC = new Set(["konseri", "konser", "tiyatro", "oyunu", "cocuk", "akustik", "ve", "ile"]);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const istanbul = d => new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
}).format(d).split(" "); // ["2026-12-28", "14:05"]
const today = istanbul(new Date())[0];

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": "etkinlik-takvimi/1.0" },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      if (attempt === 3) throw new Error(`${url}: ${e.message}`);
      await sleep(1500 * attempt);
    }
  }
}

const decode = s => s
  .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&amp;/g, "&").trim();

const event = o => ({ id: "", date: "", time: "", title: "", venue: "", price: "", url: "", free: false, city: "", image: "", ...o });

async function fromRehber() {
  const out = [];
  for (const [city, [slug]] of Object.entries(CITIES)) {
    let offset = 0;
    while (offset !== null) {
      const page = JSON.parse(await get(
        `https://etkinlikrehber.com/api/agents/v1/events?city=${slug}&limit=20&offset=${offset}`));
      if (!Array.isArray(page.items)) throw new Error("etkinlikrehber: beklenmeyen yanıt");
      for (const e of page.items) {
        out.push(event({
          id: `er-${e.slug}`, date: e.date, time: e.time ?? "", title: e.title.trim(),
          venue: e.venue?.length > 3 ? e.venue : "", url: e.url, free: e.is_free === true, city,
        }));
      }
      offset = page.next_offset > offset ? page.next_offset : null;
      await sleep(200);
    }
  }
  return out;
}

/** Yalnızca resmi RSS okunur; etkinlik sayfaları GitHub sunucularından açılmıyor. RSS mekân bilgisi vermez. */
async function fromEtkinlikIo() {
  const found = new Map(); // adres -> etkinlik ve göründüğü il sayısı
  for (const [city, [, id]] of Object.entries(CITIES)) {
    const xml = await get(`https://etkinlik.io/rss/sorgu?sehirIds=${id}`);
    if (!xml.includes("<rss")) throw new Error("etkinlik.io: beklenmeyen yanıt");
    for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const tag = name => decode(item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? "");
      const url = tag("link");
      const number = url.match(/^https:\/\/etkinlik\.io\/etkinlik\/(\d+)/)?.[1];
      const start = new Date(tag("pubDate")); // bu RSS'te pubDate etkinliğin başlangıcıdır
      if (!number || isNaN(start)) continue;
      if (found.has(url)) { found.get(url).cities++; continue; }
      const [date, time] = istanbul(start);
      const image = decode(item.match(/<enclosure[^>]*\surl="(https:[^"]+)"/)?.[1] ?? "");
      found.set(url, {
        cities: 1,
        event: event({ id: `io-${number}`, date, time: time === "00:00" ? "" : time, title: tag("title"), url, city, image }),
      });
    }
    await sleep(200);
  }
  // Çevrim içi etkinlikler bütün illerin listesinde tekrar eder; gerçek etkinlikler tek ildedir.
  return [...found.values()].filter(f => f.cities <= 2).map(f => f.event);
}
const words = s => s.replace(/^[^:]{3,14}: /, "").replace(/\([^)]*\)/g, " ")
  .toLocaleLowerCase("tr").replace(/ı/g, "i").normalize("NFD").replace(/\p{M}/gu, "")
  .split(/[^a-z0-9]+/).filter(w => w && !GENERIC.has(w));
const times = e => e.time.match(/\d\d:\d\d/g) ?? [];

/** Aynı il ve gün, birbirini kapsayan başlık, çakışan (veya bilinmeyen) saat. */
export function same(a, b) {
  if (a.city !== b.city || a.date !== b.date) return false;
  const [short, long] = [words(a.title), words(b.title)].sort((x, y) => x.length - y.length);
  if (!short.length || !short.every(w => long.includes(w))) return false;
  const [ta, tb] = [times(a), times(b)];
  return !ta.length || !tb.length || ta.some(t => tb.includes(t));
}

/** Aynı günün seanslarını tek satırda toplar: "12:30 / 14:00". */
export function joinSessions(events) {
  const groups = new Map();
  for (const e of [...events].sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id))) {
    const key = [e.city, e.date, words(e.title).join(" ")].join("|");
    const g = groups.get(key);
    if (!g) groups.set(key, { ...e });
    else if (e.time && !times(g).includes(e.time)) g.time = [g.time, e.time].filter(Boolean).join(" / ");
  }
  return [...groups.values()];
}

/** Önceki listedekiler yalnızca eksik alanları doldurur; ilk gelen kaynak esas alınır. */
export function merge(sources) {
  const out = [];
  for (const source of sources) {
    const existing = out.length;
    for (const e of source) {
      const match = out.slice(0, existing).find(o => same(o, e));
      if (!match) { out.push(e); continue; }
      for (const k of ["time", "venue", "price", "image"]) match[k] ||= e[k];
      match.free ||= e.free;
    }
  }
  return out;
}

async function main() {
  const manual = JSON.parse(await readFile(new URL("manual.json", HERE), "utf8"));
  let previous = [];
  try {
    previous = JSON.parse(await readFile(new URL("events.json", HERE), "utf8")).events;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }

  // Bir kaynak çökerse o kaynağın önceki etkinlikleri korunur; ikisi de çökerse dosyaya dokunulmaz.
  const sources = [["etkinlik.io", fromEtkinlikIo], ["etkinlikrehber.com", fromRehber]];
  const results = await Promise.allSettled(sources.map(([, load]) => load()));
  const lists = results.map((r, i) => {
    const host = sources[i][0];
    const ok = r.status === "fulfilled" && r.value.length > 0;
    if (ok) { console.log(`${host}: ${r.value.length}`); return joinSessions(r.value); }
    console.log(`::warning::${host} okunamadı, eski kayıtlar korunuyor (${r.reason?.message ?? "liste boş"})`);
    return null;
  });
  if (lists.every(l => l === null)) throw new Error("Hiçbir kaynak okunamadı, events.json değiştirilmedi.");
  const auto = lists.map((l, i) => l ?? previous.filter(e => e.url.includes(`//${sources[i][0]}/`)));

  const events = merge([...auto, manual.events.map(event)])
    .filter(e => /^\d{4}-\d\d-\d\d$/.test(e.date) && e.date >= today);
  // id değişirse uygulama aynı etkinliği yeniden bildirir; bu yüzden eski id korunur.
  const used = new Set();
  for (const e of events) {
    const old = previous.find(p => p.id === e.id) ?? previous.find(p => same(p, e) && !used.has(p.id));
    if (old && !used.has(old.id)) e.id = old.id;
    used.add(e.id);
    if (old) { // RSS'te olmayan, daha önce bulunan bilgiler
      e.venue ||= old.venue;
      e.image ||= old.image ?? "";
    }
  }
  events.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id.localeCompare(b.id));

  const feed = {
    updated: today.split("-").reverse().join("/"),
    note: manual.note && today <= manual.noteUntil ? manual.note : "",
    events,
  };
  await writeFile(new URL("events.json", HERE), JSON.stringify(feed, null, 1) + "\n");
  console.log(`events.json: ${events.length} etkinlik`);
}

if (process.argv[1] && import.meta.url.endsWith("/" + process.argv[1].split(/[\\/]/).pop())) await main();
