import { Router } from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { query, queryOne } from "../../db/pool.js";
import { env } from "../../config/env.js";
import { asyncHandler, notFound, parseOrThrow, success } from "../../lib/errors.js";
import { idParam } from "../../lib/validators.js";
import { COMPILED } from "../collections/collections.routes.js";
import * as crud from "../collections/crud.service.js";
import { publicSections } from "../sections/sections.service.js";
import { SECTION_KEYS } from "../sections/sections.config.js";
import * as events from "../events/events.service.js";
import { listDistricts } from "../districts/districts.routes.js";
import { publicSponsors } from "../sponsors/sponsors.routes.js";
import { ttlCached } from "../../lib/ttlCache.js";

const router = Router();

// Everything the single-page site renders, in one request: published section
// content plus the published records of every collection. Drafts and
// soft-deleted rows are never included.
export async function siteContent() {
  const [sections, ...lists] = await Promise.all([
    publicSections(),
    ...Object.values(COMPILED).map((c) => crud.listPublic(c)),
  ]);
  const collections = Object.fromEntries(Object.values(COMPILED).map((c, i) => [c.publicKey, lists[i]]));
  return { sections, collections };
}

router.get("/site", asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "no-cache"); // revalidate via ETag: admin changes show on the next load
  return success(res, await siteContent());
}));

router.get("/sections/:key", asyncHandler(async (req, res) => {
  if (!SECTION_KEYS.includes(req.params.key)) throw notFound("Section");
  const sections = await publicSections();
  if (!sections[req.params.key]) throw notFound("Section");
  res.set("Cache-Control", "no-cache");
  return success(res, sections[req.params.key]);
}));

// ── Thet Bajar Peth ──────────────────────────────────────────────────────

// Home-page statistics. Total events counts the approved events completed
// to date; participants are the vendors whose stall was approved; visitors
// is the site counter (it starts at a base of one million).
async function homeStats() {
  return queryOne(
    `SELECT COUNT(*) FILTER (WHERE (${events.PHASE_SQL}) = 'completed')::int AS total_events,
            COUNT(*) FILTER (WHERE (${events.PHASE_SQL}) = 'live')::int AS live_events,
            COUNT(*) FILTER (WHERE (${events.PHASE_SQL}) = 'upcoming')::int AS upcoming_events,
            COUNT(DISTINCT e.district_id)::int AS districts_covered,
            (SELECT COUNT(*) FROM vendor_registrations r JOIN events x ON x.id = r.event_id
              WHERE r.deleted_at IS NULL AND x.deleted_at IS NULL AND r.status = 'approved')::int AS total_participants,
            (SELECT value FROM site_counters WHERE key = 'visitors')::bigint AS total_visitors
       FROM events e WHERE ${events.PUBLIC_WHERE}`
  );
}

// The counters change slowly and every home-page visit reads them, so they are
// kept for a minute, so an event that has just concluded is counted within a
// minute. A new visit still gets the live total from POST /visits.
const STATS_TTL_MS = 60 * 1000;
const cachedHomeStats = ttlCached(homeStats, env.isTest ? 0 : STATS_TTL_MS);

// Events organised per district (every approved event that was not
// cancelled, past or upcoming), shown beside the upcoming count.
async function eventCountsByDistrict() {
  const rows = await query(
    `SELECT e.district_id, COUNT(*)::int AS n FROM events e
      WHERE ${events.PUBLIC_WHERE} GROUP BY e.district_id`
  );
  return new Map(rows.map((r) => [r.district_id, r.n]));
}

// Past events shown on the home page; the rest open from "View all".
const HOME_PAST_EVENTS = 6;
// Every current event is sent, so the upcoming list and the map's counts can
// never disagree because one of them was cut off.
const CURRENT_EVENTS_MAX = 1000;

// The home page's live data: statistics, completed events' stories, the events
// running today as highlights, live and upcoming events with their stall
// availability, the latest past events, districts for the map and approved
// sponsors.
//
// The "Upcoming Bajar Peth events" list and the map's per-district counts are
// built from the same rows (approved, published, not deleted, not cancelled,
// and whose to date has not ended in IST), so an event approved a moment ago
// shows in both or in neither.
router.get("/thet-bajar", asyncHandler(async (_req, res) => {
  const [stats, stories, current, past, pastTotal, districts, organised, sponsors] = await Promise.all([
    cachedHomeStats(),
    events.pastStories(),
    events.listPublic({ limit: CURRENT_EVENTS_MAX }),
    events.listPublic({ phases: ["completed"], order: "past", limit: HOME_PAST_EVENTS }),
    events.countPublic({ phases: ["completed"] }),
    listDistricts({ activeOnly: true }),
    eventCountsByDistrict(),
    publicSponsors(),
  ]);
  const byDistrict = new Map();
  for (const e of current) byDistrict.set(e.district_id, [...(byDistrict.get(e.district_id) ?? []), e.id]);
  res.set("Cache-Control", "no-cache");
  return success(res, {
    stats: { ...stats, total_visitors: Number(stats.total_visitors ?? 0) },
    stories,
    highlights: current.filter((e) => e.phase === "live"),
    events: current,
    past_events: past,
    past_total: pastTotal,
    districts: districts.map((d) => {
      const ids = byDistrict.get(d.id) ?? [];
      // event_count: upcoming and ongoing events, exactly the cards the
      // upcoming list shows for the district; organised_count: all of them.
      return { ...d, event_ids: ids, event_count: ids.length, organised_count: organised.get(d.id) ?? 0 };
    }),
    sponsors,
  });
}));

// The site counts a visit once per browser session (the site remembers
// that it did); limited per connection so the counter cannot be pumped.
const visitLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.isTest ? 1000 : 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (_req, res) => {
    const row = await queryOne("SELECT value FROM site_counters WHERE key = 'visitors'");
    return success(res, { total_visitors: Number(row?.value ?? 0), counted: false });
  },
});

router.post("/visits", visitLimit, asyncHandler(async (_req, res) => {
  const row = await queryOne(
    `UPDATE site_counters SET value = value + 1, updated_at = NOW() WHERE key = 'visitors' RETURNING value`
  );
  res.set("Cache-Control", "no-store");
  return success(res, { total_visitors: Number(row?.value ?? 0), counted: true });
}));

const eventsQuery = z.object({
  district: z.string().trim().max(40).optional().default(""),
  phase: z.enum(["current", "past"]).optional().default("current"),
  limit: z.coerce.number().int().min(1).max(100).optional().default(100),
  page: z.coerce.number().int().min(1).optional().default(1),
});

// Current events soonest first; past events most recently concluded first
// (the "View all past events" archive pages through these).
router.get("/events", asyncHandler(async (req, res) => {
  const q = parseOrThrow(eventsQuery, req.query);
  const past = q.phase === "past";
  const phases = past ? ["completed"] : ["live", "upcoming"];
  const [rows, total] = await Promise.all([
    events.listPublic({ phases, district: q.district, limit: q.limit, offset: (q.page - 1) * q.limit, order: past ? "past" : "current" }),
    events.countPublic({ phases, district: q.district }),
  ]);
  res.set("X-Total-Count", String(total));
  res.set("Cache-Control", "no-cache");
  return success(res, rows);
}));

router.get("/events/:id", asyncHandler(async (req, res) =>
  success(res, await events.getPublic(parseOrThrow(idParam, req.params.id)))));

// Polled by the registration form for its live slot counter.
router.get("/events/:id/slots", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  return success(res, await events.slots(parseOrThrow(idParam, req.params.id)));
}));

export default router;
