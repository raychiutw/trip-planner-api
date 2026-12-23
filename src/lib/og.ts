import { AppError } from '../errors';

export interface OgPreview {
  name: string;
  countries: string | null;
  destinations: string[];
  startDate: string | null;
  endDate: string | null;
}

export async function loadOgPreview(db: D1Database, tripId: string): Promise<OgPreview | null> {
  const [trip, dests, dates] = await Promise.all([
    db
      .prepare('SELECT name, title, countries FROM trips WHERE id = ?')
      .bind(tripId)
      .first<{ name: string | null; title: string | null; countries: string | null }>(),
    db
      .prepare("SELECT name FROM trip_destinations WHERE trip_id = ? AND name <> '' ORDER BY dest_order ASC LIMIT 3")
      .bind(tripId)
      .all<{ name: string }>(),
    db
      .prepare("SELECT MIN(date) AS start_date, MAX(date) AS end_date FROM trip_days WHERE trip_id = ? AND date <> ''")
      .bind(tripId)
      .first<{ start_date: string | null; end_date: string | null }>(),
  ]);
  if (!trip) return null;
  return {
    name: (trip.title || trip.name || '').trim(),
    countries: trip.countries,
    destinations: dests.results.map((d) => d.name),
    startDate: dates?.start_date ?? null,
    endDate: dates?.end_date ?? null,
  };
}

export function ogPreviewResponse(preview: OgPreview | null): Response {
  if (!preview) throw new AppError('DATA_NOT_FOUND');
  return new Response(JSON.stringify(preview), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
  });
}
