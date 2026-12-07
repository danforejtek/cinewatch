// Hlídač nových termínů: Duna: část třetí, IMAX 70mm, Cinema City Flora,
// pouze původní anglické znění s českými titulky. Notifikace přes ntfy.
// Spuštění: NTFY_TOPIC=moje-tajne-tema node watch.mts   (Node 24+, bez závislostí)

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const env = process.env;
const API_BASE = env.API_BASE ?? "https://www.cinemacity.cz/cz/data-api-service/v1/quickbook/10101";
const CINEMA_ID = env.CINEMA_ID ?? "1052"; // Praha Flora
const FILM_PATTERN = new RegExp(env.FILM_PATTERN ?? "duna.*treti", "i"); // bez diakritiky
const AUDITORIUM_PATTERN = new RegExp(env.AUDITORIUM_PATTERN ?? "imax", "i");
const REQUIRED_ATTR = env.REQUIRED_ATTR ?? "70-mm"; // prázdný řetězec = nevyžadovat
const HALL_CAPACITY = Number(env.HALL_CAPACITY ?? 385); // IMAX VOLVO, 0 = hlásit jen procenta
const HORIZON_DAYS = Number(env.HORIZON_DAYS ?? 365);
const REQUEST_DELAY_MS = Number(env.REQUEST_DELAY_MS ?? 250);
const STATE_FILE = env.STATE_FILE ?? "state/seen.json";
const NTFY_SERVER = env.NTFY_SERVER ?? "https://ntfy.sh";
const NTFY_TOPIC = env.NTFY_TOPIC;
const DRY_RUN = env.DRY_RUN === "1";

interface Film {
  id: string;
  name: string;
  link?: string;
}

interface FilmEvent {
  id: string;
  filmId: string;
  eventDateTime: string; // lokální čas kina, např. 2026-12-21T19:00:00
  attributeIds: string[];
  auditorium: string;
  bookingLink: string;
  soldOut: boolean;
  availabilityRatio?: number; // podíl volných míst, 0–1
  languages?: { original?: string[]; dubbed?: string[]; subtitles?: string[] };
}

type Seen = Record<string, string>; // id projekce -> eventDateTime

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const normalize = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "");
const isoDate = (d: Date) => d.toISOString().slice(0, 10);

async function getJson<T>(path: string): Promise<T> {
  const url = `${API_BASE}${path}?attr=&lang=cs_CZ`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (duna-watch)" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { body?: T };
      return (json.body ?? json) as T;
    } catch (err) {
      if (attempt >= 3) throw new Error(`${url}: ${(err as Error).message}`);
      await sleep(1000 * attempt);
    }
  }
}

function isEnglishWithCzechSubtitles(e: FilmEvent): boolean {
  const l = e.languages;
  if (l?.original?.length) {
    return l.original.includes("en") && !l.dubbed?.length && !!l.subtitles?.includes("cs");
  }
  // Záloha, pokud pole languages chybí.
  const a = e.attributeIds;
  return a.includes("first-subbed-lang-cs") && !a.some((x) => x.startsWith("dubbed"));
}

function matches(e: FilmEvent, filmIds: Set<string>): boolean {
  return (
    filmIds.has(e.filmId) &&
    AUDITORIUM_PATTERN.test(e.auditorium) &&
    (!REQUIRED_ATTR || e.attributeIds.includes(REQUIRED_ATTR)) &&
    isEnglishWithCzechSubtitles(e)
  );
}

function formatWhen(dt: string): string {
  const d = new Date(`${dt}Z`); // čas je už lokální, formátujeme jej jako UTC
  const day = new Intl.DateTimeFormat("cs-CZ", { weekday: "short", day: "numeric", month: "numeric", timeZone: "UTC" }).format(d);
  return `${day} ${dt.slice(11, 16)}`;
}

function formatSeats(e: FilmEvent): string {
  if (e.soldOut) return " · vyprodáno";
  const ratio = e.availabilityRatio;
  if (typeof ratio !== "number") return "";
  // API vrací jen podíl. Počet míst je dopočet z kapacity sálu, proto "~".
  return HALL_CAPACITY > 0
    ? ` · ~${Math.round(ratio * HALL_CAPACITY)} volných`
    : ` · ${Math.round(ratio * 100)} % volných`;
}

async function notify(events: FilmEvent[], filmLink: string | undefined): Promise<void> {
  const MAX_LINES = 25;
  const lines = events.slice(0, MAX_LINES).map((e) => `${formatWhen(e.eventDateTime)}${formatSeats(e)}`);
  if (events.length > MAX_LINES) lines.push(`… a dalších ${events.length - MAX_LINES}`);

  const firstFree = events.find((e) => !e.soldOut) ?? events[0];
  const payload = {
    topic: NTFY_TOPIC,
    title: `Duna 3 IMAX 70mm: ${events.length} ${events.length === 1 ? "nový termín" : events.length < 5 ? "nové termíny" : "nových termínů"}`,
    message: lines.join("\n"),
    tags: ["clapper"],
    priority: 5,
    click: events.length === 1 ? firstFree.bookingLink : (filmLink ?? firstFree.bookingLink),
    actions: [{ action: "view", label: `Koupit ${formatWhen(firstFree.eventDateTime)}`, url: firstFree.bookingLink }],
  };

  if (DRY_RUN) {
    console.log("DRY_RUN, notifikace:", JSON.stringify(payload, null, 2));
    return;
  }
  const res = await fetch(NTFY_SERVER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`ntfy: HTTP ${res.status} ${await res.text()}`);
}

async function loadSeen(): Promise<Seen> {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8")) as Seen;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

async function main(): Promise<void> {
  if (!NTFY_TOPIC && !DRY_RUN) throw new Error("Chybí proměnná NTFY_TOPIC.");

  const today = new Date();
  const until = new Date(today.getTime() + HORIZON_DAYS * 86_400_000);
  const { dates } = await getJson<{ dates: string[] }>(`/dates/in-cinema/${CINEMA_ID}/until/${isoDate(until)}`);

  const found: FilmEvent[] = [];
  let filmLink: string | undefined;
  for (const date of dates) {
    await sleep(REQUEST_DELAY_MS);
    const { films, events } = await getJson<{ films: Film[]; events: FilmEvent[] }>(
      `/film-events/in-cinema/${CINEMA_ID}/at-date/${date}`,
    );
    const wanted = films.filter((f) => FILM_PATTERN.test(normalize(f.name)));
    filmLink ??= wanted[0]?.link;
    const filmIds = new Set(wanted.map((f) => f.id));
    found.push(...events.filter((e) => matches(e, filmIds)));
  }

  const seen = await loadSeen();
  const fresh = found
    .filter((e) => !(e.id in seen))
    .sort((a, b) => a.eventDateTime.localeCompare(b.eventDateTime));
  console.log(`Dnů: ${dates.length}, odpovídajících projekcí: ${found.length}, nových: ${fresh.length}`);
  if (fresh.length === 0) return;

  // Stav se uloží až po úspěšné notifikaci. Při chybě se termíny ohlásí příště znovu.
  await notify(fresh, filmLink);

  const cutoff = isoDate(new Date(today.getTime() - 2 * 86_400_000));
  const next: Seen = {};
  for (const [id, dt] of Object.entries(seen)) if (dt >= cutoff) next[id] = dt; // úklid starých
  for (const e of fresh) next[e.id] = e.eventDateTime;

  if (DRY_RUN) return;
  await mkdir(dirname(STATE_FILE), { recursive: true });
  await writeFile(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
