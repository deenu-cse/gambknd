import { z } from 'zod';
import { logger } from '../../../config/logger.js';
import { ProviderError, type CricketProvider } from '../adapter.js';
import { buildTeamRef } from '../normalizers/match.js';
import {
  normalizeBalls,
  normalizeFixture,
  normalizePlayerDetail,
  parseSmId,
  squadPlayerOf,
  squadsFromLineup,
  smSeriesId,
  tickOf,
} from '../normalizers/sportmonks.js';
import { cleanImage } from '../normalizers/text.js';
import type { BallEvent, Country, Innings, MatchResult, PlayerProfile, ProviderCapabilities, ProviderMatch, ScoreTick, SeriesInfo, Squad } from '../types.js';
import type { SportmonksClient } from './sportmonks.client.js';
import { smFixtureSchema, smLeagueSchema, smPlayerDetailSchema, smPlayerSchema, smSeasonSchema, smTeamSchema, type SmFixture } from './sportmonks.schemas.js';

/** Parses rows one by one: one malformed fixture is dropped, not the whole list. */
function each<S extends z.ZodTypeAny>(schema: S, rows: unknown, label: string): Array<z.infer<S>> {
  if (!Array.isArray(rows)) return [];
  const out: Array<z.infer<S>> = [];
  for (const row of rows) {
    const r = schema.safeParse(row);
    if (r.success) out.push(r.data as z.infer<S>);
    else logger.warn({ label, issue: r.error.issues[0]?.message }, 'dropped malformed sportmonks row');
  }
  return out;
}

const list = z.array(z.unknown());
const LIST_INCLUDES = 'localteam,visitorteam,league,season,venue,runs';
/** Everything a live scoreboard needs, in one request. */
export const LIVE_INCLUDES = 'localteam,visitorteam,league,season,stage,venue,runs,batting,bowling,scoreboards,balls,lineup,manofmatch';

export interface LiveFixture {
  match: ProviderMatch;
  balls: BallEvent[];
  tick: ScoreTick;
  /** The playing XIs once named (empty before). */
  squads: Squad[];
}

const liveFixtureOf = (fx: SmFixture): LiveFixture => ({ match: normalizeFixture(fx), balls: normalizeBalls(fx), tick: tickOf(fx), squads: squadsFromLineup(fx) });

export interface SportmonksProviderOptions {
  /** Fixture window for getMatches(), in days around today. */
  pastDays: number;
  aheadDays: number;
  now?: () => Date;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

function idOf(providerId: string): number {
  const n = parseSmId(providerId);
  if (n === null) throw new ProviderError('NOT_FOUND', 'not a Sportmonks id');
  return n;
}

/**
 * Sportmonks Cricket v2 → internal models. Ball-by-ball for every match in the plan, live scores
 * for all in-play matches in one call (`livescores` with full includes).
 */
export class SportmonksProvider implements CricketProvider {
  readonly source = 'live' as const;
  readonly name = 'sportmonks' as const;

  constructor(
    private readonly client: SportmonksClient,
    private readonly opts: SportmonksProviderOptions = { pastDays: 2, aheadDays: 21 },
  ) {}

  get breakerStatus(): SportmonksClient['breakerStatus'] {
    return this.client.breakerStatus;
  }

  get rateRemaining(): number | null {
    return this.client.rateRemaining;
  }

  rateFor(endpoint: 'livescores' | 'fixtures'): { limit: number; remaining: number } | null {
    return this.client.rateFor(endpoint);
  }

  capabilities(): ProviderCapabilities {
    return { ballByBall: true, scorecard: true, toss: true, squads: true, playerStats: true };
  }

  /** Recent, live and upcoming fixtures across every league in the subscription. */
  async getMatches(): Promise<ProviderMatch[]> {
    const now = this.opts.now?.() ?? new Date();
    const from = new Date(now.getTime() - this.opts.pastDays * 86_400_000);
    const to = new Date(now.getTime() + this.opts.aheadDays * 86_400_000);
    const out: ProviderMatch[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const res = await this.client.get('fixtures', { 'filter[starts_between]': `${day(from)},${day(to)}`, include: LIST_INCLUDES, sort: 'starting_at', page }, list);
      for (const fx of each(smFixtureSchema, res.data, 'fixtures')) out.push(normalizeFixture(fx));
      if (!res.meta || res.meta.currentPage >= res.meta.lastPage) break;
    }
    return out;
  }

  private async fixture(providerId: string, include = LIVE_INCLUDES): Promise<SmFixture> {
    const res = await this.client.get(`fixtures/${idOf(providerId)}`, { include }, smFixtureSchema);
    return res.data;
  }

  async getMatchDetail(providerId: string): Promise<ProviderMatch> {
    return normalizeFixture(await this.fixture(providerId));
  }

  /** Match + balls from one request (what the poller and admin resync use). */
  async getFullMatch(providerId: string): Promise<LiveFixture> {
    return liveFixtureOf(await this.fixture(providerId));
  }

  /** Every in-play match, fully loaded, in a single call. */
  async getLiveFixtures(): Promise<LiveFixture[]> {
    const res = await this.client.get('livescores', { include: LIVE_INCLUDES }, list);
    return each(smFixtureSchema, res.data, 'livescores').map(liveFixtureOf);
  }

  async getLiveScore(): Promise<ScoreTick[]> {
    const res = await this.client.get('livescores', { include: 'runs' }, list);
    return each(smFixtureSchema, res.data, 'livescores').map(tickOf);
  }

  async getBallByBall(providerId: string): Promise<BallEvent[]> {
    return normalizeBalls(await this.fixture(providerId, 'balls,lineup'));
  }

  async getScorecard(providerId: string): Promise<Innings[]> {
    return (await this.getMatchDetail(providerId)).innings;
  }

  /** Playing XIs once announced; before that, each side's season squad. */
  async getSquads(ref: { providerId: string; seriesProviderId: string | null }): Promise<Squad[]> {
    const fx = await this.fixture(ref.providerId, 'localteam,visitorteam,lineup,batting');
    const fromLineup = squadsFromLineup(fx);
    if (fromLineup.length >= 2 || !fx.season_id) return fromLineup;
    const teamSquad = smTeamSchema.extend({ squad: z.array(z.unknown()).nullable().optional() });
    const squads: Squad[] = [];
    for (const teamId of [fx.localteam_id, fx.visitorteam_id]) {
      try {
        const res = await this.client.get(`teams/${teamId}/squad/${fx.season_id}`, {}, teamSquad);
        const players = each(smPlayerSchema, res.data.squad ?? [], 'squad').map((p) => squadPlayerOf(p));
        if (players.length > 0) squads.push({ team: buildTeamRef(res.data.name, res.data.code, res.data.image_path), players });
      } catch (err) {
        if (!(err instanceof ProviderError) || err.kind !== 'NOT_FOUND') throw err;
      }
    }
    return squads;
  }

  async getPlayerStats(playerId: string): Promise<PlayerProfile> {
    const res = await this.client.get(`players/${idOf(playerId)}`, { include: 'career,country' }, smPlayerDetailSchema);
    return normalizePlayerDetail(res.data);
  }

  async getResult(providerId: string): Promise<MatchResult | null> {
    return normalizeFixture(await this.fixture(providerId, 'localteam,visitorteam,runs')).result;
  }

  /** Current season of every league in the subscription. */
  async getSeries(): Promise<SeriesInfo[]> {
    const res = await this.client.get('leagues', { include: 'season' }, list);
    const row = smLeagueSchema.extend({ season_id: z.number().int().nullable().optional(), season: smSeasonSchema.nullable().optional() });
    return each(row, res.data, 'leagues')
      .filter((l) => l.season_id)
      .map((l) => ({
        providerId: smSeriesId(l.season_id as number),
        name: l.season ? `${l.name} ${l.season.name}` : l.name,
        startDate: null,
        endDate: null,
        fixtureCounts: { odi: 0, t20: 0, test: 0, total: 0 },
        squadsAnnounced: 0,
        isShadow: false,
      }));
  }

  async getCountries(): Promise<Country[]> {
    const res = await this.client.get('countries', {}, list);
    const row = z.object({ name: z.string(), image_path: z.string().nullable().optional() }).passthrough();
    return each(row, res.data, 'countries').flatMap((c) => {
      const flag = cleanImage(c.image_path ?? null);
      const code = flag ? /\/([a-z]{2,3})\.png$/i.exec(flag)?.[1]?.toUpperCase() : undefined;
      return flag && code ? [{ code, name: c.name, flagUrl: flag }] : [];
    });
  }
}
