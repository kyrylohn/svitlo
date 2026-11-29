/**
 * Розбір публічного Telegram-каналу «Дніпро Аварійка» (веб-перегляд https://t.me/s/dniproavariyka, без акаунта).
 *
 * Беремо лише пости ДТЕК (ЦЕК відкидаємо: «для ЦЕК», «🔹 Черга …») і лише строгі шаблони:
 *   - «Лінія/Група … 17.1 … Екстрені/Відновлення … до HH:MM [дата]» з «м. Дніпро» або без населених пунктів;
 *   - «графік не діє / графіку немає» і «діє графік» — статус дня.
 * Чисті функції без мережі, тож їх можна перевірити в node на збережених сторінках (див. README → «Аварійка»).
 */

export const CHANNEL = 'dniproavariyka';
export const STATUS_TTL_H = 10; // «графік не діє» вважаємо чинним стільки годин після поста
export const UNTIL_GRACE_MIN = 90; // «до 17:14» тримаємо ще стільки хвилин (часто подовжують)
const TZ = 'Europe/Kyiv';

/* У JS \w і \b знають лише латиницю, тож для кирилиці — свої (як у Python 3) */
const W = String.raw`[\p{L}\p{N}_]`;
const B = String.raw`(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const rx = (src, flags = '') => new RegExp(src.replaceAll(String.raw`\b`, B).replaceAll(String.raw`\w`, W), flags + 'u');

/* ---------- час за Києвом ---------- */
const FMT = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
export function kyivParts(ms) {
  const o = {};
  for (const p of FMT.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second };
}
/** ms UTC для київського настінного часу (d, h можуть виходити за межі — як timedelta) */
export function kyivTime(y, m, d, h = 0, mi = 0) {
  const want = Date.UTC(y, m - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = kyivParts(t);
    t += want - Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  }
  return t;
}
export function isoKyiv(ms) {
  const p = kyivParts(ms), pad = (n) => String(n).padStart(2, '0');
  const off = Math.round((Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000) / 60000);
  const sign = off >= 0 ? '+' : '-', a = Math.abs(off);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
const dayKey = (y, m, d) => { const u = new Date(Date.UTC(y, m - 1, d)); return `${u.getUTCFullYear()}-${u.getUTCMonth() + 1}-${u.getUTCDate()}`; };
const validDate = (y, m, d) => { const u = new Date(Date.UTC(y, m - 1, d)); return u.getUTCFullYear() === y && u.getUTCMonth() === m - 1 && u.getUTCDate() === d; };

/* ---------- розбір сторінки ---------- */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…' };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return m; } }
  return ENT[e.toLowerCase()] ?? m;
});

/** HTML веб-перегляду → { id: { id, ts (ms), text } } */
export function postsFromHtml(s) {
  const out = {};
  const blocks = s.split('class="tgme_widget_message_wrap').slice(1);
  for (const b of blocks) {
    const p = b.match(new RegExp(`data-post="${CHANNEL}/(\\d+)"`));
    const d = b.match(/<time datetime="([^"]+)"/);
    const t = b.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
    if (!(p && d && t)) continue;
    const ts = Date.parse(d[1]);
    if (!Number.isFinite(ts)) continue;
    let txt = t[1].replace(/<br\s*\/?>/g, '\n');
    txt = unescape(txt.replace(/<[^>]+>/g, ''));
    txt = txt.split('Чат-боти аварійних')[0].trim();
    out[+p[1]] = { id: +p[1], ts, text: txt };
  }
  return out;
}

/* ---------- правила (ті самі, що й у Python-версії для Home Assistant) ---------- */
const CEK_ADDR = rx(String.raw`(для|доя|зміни\b[^\n]*|графік\w*)\s*(споживач\w*\s*)?ЦЕК|ЦЕК\s+у\s+вас|^\s*🔹?\s*Черга\s`, 'im');
const NE_DIIE = rx(String.raw`графік\w*\s+(зараз\s+)?(НЕ\s+ді[єю]|не\s+застосову|НЕМАЄ|назараз\s+не\s+діє)|графіки\s+не\s+діють`, 'i');
const DIIE = rx(String.raw`\+\s*графік|по\s+факту\s+діє\s+графік|притримуйтесь\s+цього\s+графіку`, 'i');
// пост із графіком ДТЕК: скидає «не діє», лише якщо графік на день поста (не «на завтра»)
const SCHEDULE = rx(String.raw`ГРАФІК\s+ВІДКЛЮЧЕНЬ\s+ДЛЯ|^\s*(?:\S+\s+)*?Графік\s+ДТЕК`, 'im');
const MONTHS = Object.fromEntries('січ лют бер квіт трав черв лип серп верес жовт листоп груд'.split(' ').map((m, i) => [m, i + 1]));
const HEAD = rx(String.raw`(?:^|(?<=\s))(?:По\s+)?(?:лінії|лінія|групі|групах|група|групи)\s*\)?\s*((?:\d{1,2}\.\d[\s,та і)]*)+)`, 'gim');
const UNTIL = rx(String.raw`\bдо\s*(\d{1,2})[:.](\d{2})(?:\s+(\d{2})\.(\d{2})\.(\d{4}))?`, 'i');
const PLACE = rx(String.raw`\b(м\.|с\.|с-ще|смт|сел\b|сільська|селищна)`, 'i');
const DNIPRO = rx(String.raw`дніпр[оі]\b|ж/м`, 'i');
const REST = rx(String.raw`для\s+решти\s+області`, 'i');
const HERE_NOT = rx(String.raw`Тут\s+графіки\s+не\s+діють`, 'i');
const KIND_START = rx(String.raw`^(?:екстрен|відновлен|аварійн)`, 'i');
const SPLIT = rx(String.raw`(?=\b(?:Екстрен|Відновлен|Аварійн))`, 'i');
const MAYBE = rx(String.raw`можлив\w*\s+(?:буде\s+)?(?:подовж|затримк)|затримк`, 'i');
const GATE_SCHED = rx('екстрен|відновлен|аварійн', 'i');
const GATE = rx('екстрен|відновлен|аварійн|подовж|знеструм', 'i');
const DATE_FULL = /(\d{1,2})\.(\d{2})\.(\d{4})/;
const DATE_WORD = rx(String.raw`\bна\s+(\d{1,2})\s+([а-яії]+)`, 'i');
const TOMORROW = rx(String.raw`на\s+завтра`, 'i');

export const isCek = (text) => CEK_ADDR.test(text);
const squash = (s, n) => Array.from(s.trim().split(/\s+/).join(' ')).slice(0, n).join('');

/** Дата, на яку опубліковано графік: «на 12 Листопада», «13.11.2026», «на завтра»; інакше день поста. */
function scheduleDay(text, p) {
  let m = text.match(DATE_FULL);
  if (m) return validDate(+m[3], +m[2], +m[1]) ? dayKey(+m[3], +m[2], +m[1]) : null;
  m = text.match(DATE_WORD);
  if (m) {
    const w = m[2].toLowerCase();
    const mon = Object.entries(MONTHS).find(([k]) => w.startsWith(k));
    if (mon) return validDate(p.y, mon[1], +m[1]) ? dayKey(p.y, mon[1], +m[1]) : null;
  }
  if (TOMORROW.test(text)) return dayKey(p.y, p.m, p.d + 1);
  return dayKey(p.y, p.m, p.d);
}

/** 'ne_diie' / 'diie' / null. «Ні ЦЕК, ні ДТЕК не діє» — теж ne_diie. */
export function statusOf(text, postTs) {
  if ((NE_DIIE.test(text) && !REST.test(text)) || HERE_NOT.test(text)) return 'ne_diie';
  if (isCek(text)) return null;
  if (DIIE.test(text)) return 'diie';
  if (SCHEDULE.test(text) && postTs != null) {
    const p = kyivParts(postTs);
    if (scheduleDay(text, p) === dayKey(p.y, p.m, p.d)) return 'diie';
  }
  return null;
}

/** Знахідки для групи: [{ until (ms), kind, mozhlyve_podovzhennia, line }] */
export function groupEntries(post, group) {
  const text = post.text;
  if (isCek(text)) return [];
  const heads = [...text.matchAll(HEAD)];
  const sched = SCHEDULE.test(text);
  const res = [];
  heads.forEach((h, i) => {
    const groups = h[1].match(/\d{1,2}\.\d/g) || [];
    if (!groups.includes(group)) return;
    const block = text.slice(h.index, i + 1 < heads.length ? heads[i + 1].index : text.length);
    if (!(sched ? GATE_SCHED : GATE).test(block)) return;
    // блок ділимо на записи за «Екстрені …» / «Відновлення …»; місце може йти після часу
    const parts = block.split(SPLIT);
    const headLine = block.split(/\r\n|\n|\r/)[0];
    const local = kyivParts(post.ts);
    for (const part of parts) {
      const m = part.match(UNTIL);
      if (!m) continue;
      const ok = DNIPRO.test(part) || DNIPRO.test(headLine) || !(PLACE.test(part) || PLACE.test(headLine));
      if (!ok) continue;
      const [, hh, mm, dd, mo, yy] = m;
      let until;
      if (dd) {
        if (!validDate(+yy, +mo, +dd)) continue;
        until = kyivTime(+yy, +mo, +dd, +hh, +mm);
      } else {
        until = kyivTime(local.y, local.m, local.d, +hh, +mm);
        if (until < post.ts - 3 * 3600e3) until = kyivTime(local.y, local.m, local.d + 1, +hh, +mm); // «до 01:00», написане ввечері
      }
      const kind = /^відновлен/iu.test(part) ? 'vidnovlennia' : /подовжено/iu.test(part) ? 'podovzheno' : 'ekstreni';
      if (sched && !KIND_START.test(part)) continue; // у пості-графіку «можливе подовження до 20:00» — це не екстрені
      res.push({ until, kind, mozhlyve_podovzhennia: MAYBE.test(block), line: squash(part, 160) });
    }
  });
  return res;
}

/** Стан для групи на момент now (ms). posts: { id: { id, ts, text } }. */
export function evaluate(posts, now, group) {
  let found = null, status = null;
  for (const id of Object.keys(posts).map(Number).sort((a, b) => a - b)) {
    const p = posts[id];
    const g = groupEntries(p, group);
    if (g.length) found = { ...g.reduce((a, b) => (b.until > a.until ? b : a)), post: p }; // пізніший пост перемагає; у межах поста — найпізніший час
    const s = statusOf(p.text, p.ts);
    if (s) status = { value: s, post: p };
  }
  const out = { group, do: null, ne_diie: false };
  if (found) {
    Object.assign(out, {
      kind: found.kind, mozhlyve_podovzhennia: found.mozhlyve_podovzhennia, text: found.line,
      post: `https://t.me/${CHANNEL}/${found.post.id}`, post_time: isoKyiv(found.post.ts), until: isoKyiv(found.until)
    });
    if (found.until + UNTIL_GRACE_MIN * 60e3 > now) out.do = isoKyiv(found.until);
  }
  if (status) {
    out.status = {
      value: status.value, post: `https://t.me/${CHANNEL}/${status.post.id}`, post_time: isoKyiv(status.post.ts),
      text: squash(status.post.text, 200)
    };
    out.ne_diie = status.value === 'ne_diie' && status.post.ts > now - STATUS_TTL_H * 3600e3;
  }
  return out;
}
