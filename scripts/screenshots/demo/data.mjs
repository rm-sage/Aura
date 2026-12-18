// Filler data: an invented playlist + program guide, logos, and one poster.
// Every channel, program and title name here is made up.

const b64 = (s) => "data:image/svg+xml;base64," + Buffer.from(s).toString("base64");

/** A 64 px tile logo: gradient tile + one simple white glyph. */
function logo(a, b, glyph) {
  return b64(`<svg xmlns='http://www.w3.org/2000/svg' width='128' height='128' viewBox='0 0 64 64'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='${a}'/><stop offset='1' stop-color='${b}'/></linearGradient></defs><rect x='3' y='3' width='58' height='58' rx='15' fill='url(#g)'/><g fill='none' stroke='#fff' stroke-width='5' stroke-linecap='round' stroke-linejoin='round'>${glyph}</g></svg>`);
}
const G = {
  bars: "<path d='M18 42V30M32 42V20M46 42V34'/>",
  wave: "<path d='M14 36c6-10 12-10 18 0s12 10 18 0'/>",
  ring: "<circle cx='32' cy='32' r='14'/>",
  orbit: "<circle cx='32' cy='32' r='6' fill='#fff'/><ellipse cx='32' cy='32' rx='19' ry='8' transform='rotate(-28 32 32)'/>",
  peak: "<path d='M13 45l13-22 9 14 5-7 11 15z'/>",
  play: "<path d='M25 20l20 12-20 12z' fill='#fff'/>",
  leaf: "<path d='M20 44C18 26 30 18 46 18c0 18-8 28-24 24M20 46l14-16'/>",
  kite: "<path d='M32 14l13 15-13 15-13-15zM32 44c0 6 6 4 6 9'/>",
  note: "<circle cx='24' cy='43' r='5' fill='#fff'/><path d='M29 43V20l15-4v21'/><circle cx='39' cy='38' r='5' fill='#fff'/>",
  moon: "<path d='M43 37A16 16 0 1 1 28 18a13 13 0 0 0 15 19z' fill='#fff'/>",
  cup: "<path d='M18 26h22v10a9 9 0 0 1-9 9h-4a9 9 0 0 1-9-9zM40 29h4a4 4 0 0 1 0 9h-4M25 14v5M33 14v5'/>",
  flag: "<path d='M22 48V17h22l-6 8 6 8H22'/>",
  house: "<path d='M15 33l17-15 17 15M21 30v16h22V30'/>",
  star: "<path d='M32 15l5 12 13 1-10 8 3 13-11-7-11 7 3-13-10-8 13-1z' fill='#fff' stroke-width='2'/>",
  sun: "<circle cx='32' cy='32' r='8' fill='#fff'/><path d='M32 14v4M32 46v4M14 32h4M46 32h4M20 20l2 2M42 42l2 2M44 20l-2 2M22 42l-2 2'/>",
  column: "<path d='M18 47h28M20 22h24M32 14l14 8H18zM24 26v17M32 26v17M40 26v17'/>",
  brush: "<path d='M20 45c8 2 10-4 8-8M29 36l17-19'/>",
  smile: "<circle cx='32' cy='32' r='17'/><path d='M24 36c4 6 12 6 16 0M26 26v1M38 26v1'/>",
};

// [name, group, logo, [[program, minutes], ...], offset minutes past the hour]
export const CHANNELS = [
  ["Harborlight News", "News", ["#1d4ed8", "#38bdf8", G.bars], [["The Evening Ledger", 60], ["Harbor Desk", 30], ["World in Brief", 30], ["Night Briefing", 60]], 0],
  ["Northgate 24", "News", ["#b91c1c", "#f97316", G.flag], [["City Hall Tonight", 30], ["The Open Question", 60], ["Headlines at a Glance", 30], ["Late Wire", 60]], 0],
  ["Skylark Weather", "News", ["#0284c7", "#7dd3fc", G.sun], [["Coast to Coast Forecast", 30], ["Storm Notebook", 45], ["Tomorrow, Hour by Hour", 45]], -15],
  ["Cinder Cinema", "Movies", ["#7c2d12", "#fb923c", G.play], [["The Last Lamplighter", 115], ["A Map of Quiet Rivers", 105], ["Paper Harbor", 95]], -40],
  ["Velvet Reel", "Movies", ["#6d28d9", "#c084fc", G.star], [["Midnight on Alder Street", 100], ["The Glass Orchard", 110], ["Seven Letters Home", 95]], -25],
  ["Lantern Drama", "Entertainment", ["#92400e", "#fbbf24", G.house], [["Saltmarsh", 60], ["The Winter Tenants", 60], ["Ferrymen", 60]], 0],
  ["Sidewalk Comedy", "Entertainment", ["#be185d", "#f472b6", G.smile], [["Room for Rent", 30], ["Third Floor Walkup", 30], ["Nobody Asked Dennis", 30], ["The Spare Key", 30]], 0],
  ["Stonepath History", "Documentary", ["#57534e", "#a8a29e", G.column], [["Bridges That Vanished", 50], ["The Salt Road", 50], ["Letters from the Archive", 50]], -20],
  ["Orbit Nine", "Documentary", ["#312e81", "#818cf8", G.orbit], [["How Far Is Far", 60], ["Signals from the Dark", 60], ["Built to Float", 60]], -30],
  ["Fernway Nature", "Documentary", ["#166534", "#4ade80", G.leaf], [["Valley of the Herons", 55], ["Under the Ice Shelf", 50], ["Forest After Rain", 45]], -10],
  ["Longfield Sports", "Sports", ["#065f46", "#34d399", G.ring], [["Rowing: Lakeside Final", 90], ["Matchday Review", 30], ["Track Night Live", 90]], -30],
  ["Overcrest Outdoors", "Sports", ["#0f766e", "#5eead4", G.peak], [["First Ascent", 45], ["Cold Water Diaries", 45], ["Trailhead", 30]], 0],
  ["Copperline Music", "Music", ["#9a3412", "#fdba74", G.note], [["Live from Studio Four", 60], ["Slow Vinyl Hour", 60], ["New Strings", 30]], 0],
  ["Tidepool Ambient", "Music", ["#155e75", "#67e8f9", G.wave], [["Rain on Tin Roofs", 120], ["Harbor at Dawn", 120]], -60],
  ["Paper Kite Kids", "Kids", ["#c2410c", "#fde047", G.kite], [["Milo and the Moon Bus", 20], ["The Button Brigade", 20], ["Otter Post", 20]], 0],
  ["Copper Kettle", "Lifestyle", ["#a16207", "#fcd34d", G.cup], [["One Pot Wonders", 30], ["The Bread Shed", 60], ["Market Morning", 30]], 0],
  ["Quillworks Arts", "Lifestyle", ["#86198f", "#e879f9", G.brush], [["A Room for Painting", 60], ["Clay and Fire", 30], ["Sketchbook", 30]], -15],
  ["Nightjar Late", "Entertainment", ["#1e293b", "#64748b", G.moon], [["Quiet Hours", 60], ["The Long Interview", 90], ["After Midnight", 60]], -10],
  ["Harborlight Business", "News", ["#1e3a8a", "#60a5fa", G.bars], [["Closing Figures", 30], ["Small Shop, Big Street", 60], ["The Week Ahead", 30]], 0],
  ["Velvet Reel Classics", "Movies", ["#4c1d95", "#a78bfa", G.star], [["The Clockmaker of Wren Lane", 95], ["Two Tickets to Nowhere", 100]], -35],
  ["Pinwheel Toons", "Kids", ["#0369a1", "#a3e635", G.kite], [["Captain Teacup", 15], ["Snail Patrol", 15], ["The Upside Garden", 30]], 0],
  ["Longfield Sports 2", "Sports", ["#14532d", "#86efac", G.ring], [["Table Tennis Open", 120], ["Hillclimb Classics", 60]], -45],
  ["Copperline Jazz", "Music", ["#7f1d1d", "#fca5a5", G.note], [["Brass After Dark", 90], ["The Corner Trio", 60]], -20],
  ["Fernway Oceans", "Documentary", ["#134e4a", "#2dd4bf", G.wave], [["Kelp Cathedral", 50], ["The Slow Migration", 50]], -15],
];

const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export function buildM3u(epgUrl) {
  const out = [`#EXTM3U url-tvg="${epgUrl}"`];
  CHANNELS.forEach(([name, group, [a, b, g]], i) => {
    out.push(`#EXTINF:-1 tvg-id="${slug(name)}.demo" tvg-logo="${logo(a, b, g)}" group-title="${group}",${name}`);
    out.push(`https://demo.invalid/live/${i + 1}.m3u8`);
  });
  return out.join("\n");
}

export function buildXmltv(nowMs) {
  const p2 = (n) => String(n).padStart(2, "0");
  const t = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}00 +0000`; };
  const hour = new Date(nowMs).setMinutes(0, 0, 0);
  const out = ["<?xml version='1.0' encoding='UTF-8'?>", "<tv>"];
  for (const [name] of CHANNELS) out.push(`<channel id="${slug(name)}.demo"><display-name>${name}</display-name></channel>`);
  for (const [name, group, , progs, off] of CHANNELS) {
    let at = hour + off * 60_000;
    for (let i = 0; at < hour + 10 * 3_600_000; i++) {
      const [title, min] = progs[i % progs.length];
      out.push(`<programme start="${t(at)}" stop="${t(at + min * 60_000)}" channel="${slug(name)}.demo"><title>${title}</title><category>${group}</category></programme>`);
      at += min * 60_000;
    }
  }
  out.push("</tv>");
  return out.join("\n");
}

export function favorites(sourceId, sourceName, names) {
  return names.map((n, k) => {
    const i = CHANNELS.findIndex((c) => c[0] === n);
    const [name, group, [a, b, g]] = CHANNELS[i];
    const id = `${slug(name)}.demo`;
    return { key: `${sourceId}::${id}`, sourceId, sourceName, addedAt: 1_700_000_000_000 + k,
      channel: { id, tvgId: id, name, logo: logo(a, b, g), group, url: `https://demo.invalid/live/${i + 1}.m3u8`, catchupSource: null, durationSec: -1, attrs: {} } };
  });
}

/** Generated 2:3 poster: lighthouse at dusk, invented title. */
export const POSTER = b64(`<svg xmlns='http://www.w3.org/2000/svg' width='300' height='450' viewBox='0 0 300 450'>
<defs><linearGradient id='s' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#1b1c4b'/><stop offset='.45' stop-color='#7a3b78'/><stop offset='.72' stop-color='#f08a5d'/><stop offset='1' stop-color='#f9d38c'/></linearGradient>
<linearGradient id='w' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#3a2a5e'/><stop offset='1' stop-color='#0d1030'/></linearGradient>
<linearGradient id='b' x1='1' y1='0' x2='0' y2='0'><stop offset='0' stop-color='#ffe9a8' stop-opacity='.95'/><stop offset='1' stop-color='#ffe9a8' stop-opacity='0'/></linearGradient></defs>
<rect width='300' height='450' fill='url(#s)'/><circle cx='86' cy='252' r='38' fill='#ffe3a3'/>
<path d='M200 150L0 92v86z' fill='url(#b)'/>
<rect y='300' width='300' height='150' fill='url(#w)'/><path d='M60 318h52M50 334h72M66 350h40' stroke='#ffd79a' stroke-width='4' stroke-linecap='round' opacity='.7'/>
<path d='M130 330c30-40 60-46 90-44s60 18 80 34v130H110z' fill='#0b0d26'/>
<path d='M186 300l8-132h28l8 132z' fill='#f4ede4'/><path d='M190 236h36l2 28h-40zM193 184h30l1.600 24h-33z' fill='#c8443f'/>
<rect x='190' y='146' width='36' height='22' rx='3' fill='#ffe9a8'/><path d='M186 146l22-20 22 20z' fill='#2a1a3a'/>
<text x='150' y='398' text-anchor='middle' font-family='Georgia, serif' font-size='30' letter-spacing='3' fill='#fff'>THE LANTERN</text>
<text x='150' y='430' text-anchor='middle' font-family='Georgia, serif' font-size='30' letter-spacing='3' fill='#fff'>COAST</text></svg>`);

/** Generated 16:9 backdrop for the same invented title: the lighthouse coast
 *  at dusk, no text (the waiting room draws the title over it). */
export const BACKDROP = b64(`<svg xmlns='http://www.w3.org/2000/svg' width='1920' height='1080' viewBox='0 0 1920 1080'>
<defs><linearGradient id='s' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#141640'/><stop offset='.42' stop-color='#6b3570'/><stop offset='.66' stop-color='#e07a55'/><stop offset='.8' stop-color='#f6c98a'/></linearGradient>
<linearGradient id='w' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#3b2b5f'/><stop offset='1' stop-color='#0b0e2a'/></linearGradient>
<linearGradient id='b' x1='1' y1='0' x2='0' y2='0'><stop offset='0' stop-color='#ffe9a8' stop-opacity='.9'/><stop offset='1' stop-color='#ffe9a8' stop-opacity='0'/></linearGradient></defs>
<rect width='1920' height='1080' fill='url(#s)'/><circle cx='560' cy='690' r='110' fill='#ffe0a0'/>
<path d='M1350 330L180 170v330z' fill='url(#b)'/>
<rect y='760' width='1920' height='320' fill='url(#w)'/>
<path d='M420 800h280M380 836h360M450 872h220M480 908h160' stroke='#ffd79a' stroke-width='9' stroke-linecap='round' opacity='.6'/>
<path d='M980 820c160-170 330-200 500-190s300 80 440 150v300H920z' fill='#090b22'/>
<path d='M1290 680l26-420h92l26 420z' fill='#f2ebe2'/><path d='M1300 500h120l5 80h-130zM1308 340h104l4 70h-112z' fill='#c4423e'/>
<rect x='1300' y='196' width='120' height='70' rx='8' fill='#ffe9a8'/><path d='M1288 198l72-62 72 62z' fill='#26173a'/>
<path d='M0 900c240-30 420-10 640 20' stroke='#f8c48a' stroke-width='3' opacity='.25' fill='none'/></svg>`);
