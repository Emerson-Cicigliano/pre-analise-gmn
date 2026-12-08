import "server-only";
import { businessInfoRaw, hasDataForSeo, mapsSearchRaw } from "./dataforseo";
import { AppError as PlacesError } from "./http";
import type { LatLng, PlaceDetails, PlaceSummary, Review } from "./types";

export { errorResponse } from "./http";

/**
 * Busca e ficha dos perfis. Duas fontes possíveis:
 * - DataForSEO (padrão): não precisa de conta no Google Cloud.
 * - Google Places API (opcional): usada primeiro quando GOOGLE_PLACES_API_KEY existe, por causa da cota grátis.
 *   Se ela falhar e a DataForSEO estiver configurada, a consulta é refeita na DataForSEO.
 */

const BASE = "https://places.googleapis.com/v1";
const CACHE_TTL_MS = 60 * 60 * 1000;

export const hasPlaces = () => !!process.env.GOOGLE_PLACES_API_KEY;

// Cache em memória para não pagar duas vezes pela mesma consulta durante a sessão.
const g = globalThis as unknown as { __placesCache?: Map<string, { at: number; value: unknown }> };
const cache = (g.__placesCache ??= new Map());

async function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as T;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Usa a Places quando configurada (com a DataForSEO de reserva); senão, só a DataForSEO. */
async function withSource<T>(viaPlaces: () => Promise<T>, viaDfs: () => Promise<T>): Promise<T> {
  if (hasPlaces()) {
    try {
      return await viaPlaces();
    } catch (err) {
      if (!hasDataForSeo()) throw err;
      console.warn("Places API falhou; usando a DataForSEO.", err);
    }
  }
  if (!hasDataForSeo()) {
    throw new PlacesError(
      "Nenhuma fonte de dados configurada. Preencha DATAFORSEO_LOGIN e DATAFORSEO_PASSWORD (ou GOOGLE_PLACES_API_KEY) e publique de novo.",
      500,
    );
  }
  return viaDfs();
}

async function call(url: string, fieldMask: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": process.env.GOOGLE_PLACES_API_KEY ?? "",
      "X-Goog-FieldMask": fieldMask,
      ...(init.headers ?? {}),
    },
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message ?? `Erro ${res.status} na Places API`;
    throw new PlacesError(msg, res.status);
  }
  return body;
}

// ---------- Places: mapeamento da resposta crua ----------

type Raw = Record<string, any>;

function toSummary(p: Raw): PlaceSummary {
  return {
    id: p.id,
    name: p.displayName?.text ?? "(sem nome)",
    address: p.formattedAddress ?? "",
    location: { latitude: p.location?.latitude ?? 0, longitude: p.location?.longitude ?? 0 },
    rating: typeof p.rating === "number" ? p.rating : null,
    userRatingCount: p.userRatingCount ?? 0,
    category: p.primaryTypeDisplayName?.text ?? null,
    mapsUri: p.googleMapsUri ?? null,
  };
}

function hasAnyTrue(obj: Raw | undefined): boolean {
  return !!obj && Object.values(obj).some((v) => v === true);
}

function toDetails(p: Raw): PlaceDetails {
  const reviews: Review[] = (p.reviews ?? []).map((r: Raw) => ({
    rating: r.rating ?? 0,
    text: r.text?.text ?? r.originalText?.text ?? "",
    author: r.authorAttribution?.displayName ?? "Anônimo",
    publishTime: r.publishTime ?? null,
    relativeTime: r.relativePublishTimeDescription ?? null,
  }));
  return {
    ...toSummary(p),
    source: "places",
    website: p.websiteUri ?? null,
    phone: p.nationalPhoneNumber ?? p.internationalPhoneNumber ?? null,
    hours: p.regularOpeningHours?.weekdayDescriptions ?? [],
    photosCount: (p.photos ?? []).length,
    businessStatus: p.businessStatus ?? null,
    editorialSummary: p.editorialSummary?.text ?? null,
    types: p.types ?? [],
    reviews,
    hasPaymentOptions: hasAnyTrue(p.paymentOptions),
    hasAccessibility: hasAnyTrue(p.accessibilityOptions),
    hasParking: hasAnyTrue(p.parkingOptions),
  };
}

// ---------- DataForSEO: mapeamento da resposta crua ----------

function mapsLink(placeId: string, cid: unknown): string {
  return cid ? `https://maps.google.com/?cid=${cid}` : `https://www.google.com/maps/place/?q=place_id:${placeId}`;
}

function dfsSummary(i: Raw): PlaceSummary {
  return {
    id: i.place_id,
    name: i.title ?? "(sem nome)",
    address: i.address ?? "",
    location: { latitude: Number(i.latitude) || 0, longitude: Number(i.longitude) || 0 },
    rating: typeof i.rating?.value === "number" ? i.rating.value : null,
    userRatingCount: i.rating?.votes_count ?? 0,
    category: i.category ?? null,
    mapsUri: mapsLink(i.place_id, i.cid),
  };
}

const DAYS: [string, string][] = [
  ["monday", "segunda-feira"],
  ["tuesday", "terça-feira"],
  ["wednesday", "quarta-feira"],
  ["thursday", "quinta-feira"],
  ["friday", "sexta-feira"],
  ["saturday", "sábado"],
  ["sunday", "domingo"],
];

const hhmm = (t: Raw | undefined) =>
  `${String(t?.hour ?? 0).padStart(2, "0")}:${String(t?.minute ?? 0).padStart(2, "0")}`;

/** Horários no mesmo formato da Places ("segunda-feira: 08:00–18:00"). Vazio quando o perfil não tem horário. */
function dfsHours(item: Raw): string[] {
  const table: Raw | undefined = (item.work_time?.work_hours ?? item.work_hours)?.timetable;
  if (!table || !DAYS.some(([k]) => Array.isArray(table[k]) && table[k].length)) return [];
  return DAYS.map(([k, label]) => {
    const spans: Raw[] = Array.isArray(table[k]) ? table[k] : [];
    if (!spans.length) return `${label}: Fechado`;
    return `${label}: ${spans.map((s) => `${hhmm(s.open)}–${hhmm(s.close)}`).join(", ")}`;
  });
}

function dfsStatus(item: Raw): string {
  const s = String((item.work_time?.work_hours ?? item.work_hours)?.current_status ?? "");
  if (s === "temporarily_closed") return "CLOSED_TEMPORARILY";
  if (s === "closed_forever") return "CLOSED_PERMANENTLY";
  return "OPERATIONAL";
}

/** Atributos marcados no perfil como "grupo:atributo" (ex.: "accessibility:has_wheelchair_accessible_entrance"). */
function dfsAttributes(item: Raw): string[] {
  const groups: Raw = item.attributes?.available_attributes ?? {};
  return Object.entries(groups).flatMap(([group, list]) =>
    Array.isArray(list) ? list.map((a) => `${group}:${a}`.toLowerCase()) : [],
  );
}

function dfsDetails(item: Raw): PlaceDetails {
  const attrs = dfsAttributes(item);
  const has = (re: RegExp) => attrs.some((a) => re.test(a));
  return {
    ...dfsSummary(item),
    source: "dataforseo",
    website: item.url ?? null,
    phone: item.phone ?? null,
    hours: dfsHours(item),
    // Total real de fotos do perfil (a Places para em 10).
    photosCount: item.total_photos ?? 0,
    businessStatus: dfsStatus(item),
    editorialSummary: null,
    types: item.category_ids ?? [],
    // A ficha da DataForSEO não traz avaliações; elas vêm pela tarefa de avaliações.
    reviews: [],
    hasPaymentOptions: has(/pay|pagamento|credit|debit|nfc|cash|pix/),
    hasAccessibility: has(/accessib|acessib|wheelchair/),
    // "accessibility:has_wheelchair_accessible_parking" é acessibilidade, não estacionamento.
    hasParking: attrs.some((a) => /parking|estacionamento/.test(a) && !a.startsWith("accessibility:")),
  };
}

/** Zoom do mapa equivalente ao raio da busca (500 m ≈ 16z, 5 km ≈ 13z, 50 km ≈ 9z). */
function zoomForRadius(radiusM: number) {
  return Math.min(17, Math.max(9, Math.round(16 - Math.log2(Math.max(radiusM, 100) / 500))));
}

// ---------- chamadas ----------

const SUMMARY_FIELDS = [
  "id",
  "displayName",
  "formattedAddress",
  "location",
  "rating",
  "userRatingCount",
  "primaryTypeDisplayName",
  "googleMapsUri",
];

const DETAIL_FIELDS = [
  ...SUMMARY_FIELDS,
  "websiteUri",
  "nationalPhoneNumber",
  "internationalPhoneNumber",
  "regularOpeningHours",
  "photos",
  "businessStatus",
  "editorialSummary",
  "types",
  "reviews",
  "paymentOptions",
  "accessibilityOptions",
  "parkingOptions",
];

type SearchOpts = {
  query: string;
  center?: LatLng;
  radiusM?: number;
  pageSize?: number;
};

function searchBody({ query, center, radiusM, pageSize = 20 }: SearchOpts) {
  return {
    textQuery: query,
    languageCode: "pt-BR",
    regionCode: "BR",
    pageSize,
    ...(center && {
      locationBias: {
        circle: { center, radius: Math.min(Math.max(radiusM ?? 5000, 1), 50000) },
      },
    }),
  };
}

async function dfsSearch({ query, center, radiusM, pageSize = 20 }: SearchOpts): Promise<PlaceSummary[]> {
  const where = center
    ? { coordinate: `${center.latitude.toFixed(7)},${center.longitude.toFixed(7)},${zoomForRadius(radiusM ?? 5000)}z` }
    : { country: true as const };
  const items = await mapsSearchRaw(query, where, Math.max(pageSize, 10));
  return items
    .filter((i) => typeof i.place_id === "string" && i.place_id)
    .slice(0, pageSize)
    .map(dfsSummary);
}

/** Busca completa (nome, nota, avaliações...). Na Places é cobrada como Text Search Pro. */
export function searchPlaces(opts: SearchOpts): Promise<PlaceSummary[]> {
  const body = searchBody(opts);
  return cached(`search:${JSON.stringify(body)}`, () =>
    withSource(
      async () => {
        const data = await call(`${BASE}/places:searchText`, SUMMARY_FIELDS.map((f) => `places.${f}`).join(","), {
          method: "POST",
          body: JSON.stringify(body),
        });
        return (data.places ?? []).map(toSummary);
      },
      () => dfsSearch(opts),
    ),
  );
}

/** Busca que devolve só IDs, na ordem do Google. Na Places é a consulta mais barata da API. */
export function searchPlaceIds(opts: SearchOpts): Promise<string[]> {
  const body = searchBody(opts);
  return cached(`ids:${JSON.stringify(body)}`, () =>
    withSource(
      async () => {
        const data = await call(`${BASE}/places:searchText`, "places.id", {
          method: "POST",
          body: JSON.stringify(body),
        });
        return (data.places ?? []).map((p: Raw) => p.id as string);
      },
      async () => (await dfsSearch(opts)).map((p) => p.id),
    ),
  );
}

export function getPlaceDetails(id: string): Promise<PlaceDetails> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new PlacesError("ID de local inválido", 400);
  return cached(`details:${id}`, () =>
    withSource(
      async () => toDetails(await call(`${BASE}/places/${id}?languageCode=pt-BR&regionCode=BR`, DETAIL_FIELDS.join(","))),
      async () => dfsDetails(await businessInfoRaw(id)),
    ),
  );
}
