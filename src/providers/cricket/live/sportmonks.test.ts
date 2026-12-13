import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { env } from '../../../config/env.js';
import { getRedis } from '../../../config/redis.js';
import { reevaluateMatch } from '../../../modules/markets/engine.js';
import { Market } from '../../../modules/markets/market.model.js';
import { BallEventModel, Match } from '../../../modules/matches/match.model.js';
import { syncMatch } from '../../../modules/matches/sync.service.js';
import { updateSettings } from '../../../modules/settings/settings.service.js';
import { useTestApp } from '../../../tests/helpers.js';
import { sportmonksTick } from '../../../workers/poller.js';
import { ProviderError } from '../adapter.js';
import { deriveInnings } from '../derive.js';
import { describeBall, normalizeBalls, normalizeFixture, parseSmId, roleOf, splitScore, squadsFromLineup, tickOf } from '../normalizers/sportmonks.js';
import { CircuitBreaker } from './resilience.js';
import { readSportmonksUsage, SportmonksClient } from './sportmonks.client.js';
import { smFixtureSchema, smPlayerSchema, smScoreSchema } from './sportmonks.schemas.js';
import { SportmonksProvider } from './sportmonksProvider.js';

const { app } = useTestApp();

const TOKEN = 'sm-test-token-000';

// ── Raw payload builders, shaped like captured Sportmonks responses ──
const team = (id: number, name: string, code: string) => ({ resource: 'teams', id, name, code, image_path: `https://cdn.example.test/t/${id}.png`, national_team: true });
const player = (id: number, fullname: string, team_id: number) => ({ id, fullname, firstname: '', lastname: '', battingstyle: 'right-hand-bat', bowlingstyle: 'right-arm-fast', position: { name: 'Batsman' }, lineup: { team_id, captain: false, wicketkeeper: false, substitution: false } });

const SCORES = {
  dot: { id: 82, name: 'No Run', runs: 0, four: false, six: false, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: false, ball: true, out: false },
  one: { id: 69, name: '1 Run', runs: 1, four: false, six: false, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: false, ball: true, out: false },
  four: { id: 47, name: 'FOUR', runs: 4, four: true, six: false, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: false, ball: true, out: false },
  six: { id: 53, name: 'SIX', runs: 6, four: false, six: true, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: false, ball: true, out: false },
  wide: { id: 17, name: '1 Wide', runs: 1, four: false, six: false, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: false, ball: false, out: false },
  wide4b: { id: 18, name: '1 Wide + 4 Bye', runs: 1, four: false, six: false, bye: 4, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: false, ball: false, out: false },
  nbFour: { id: 13, name: '1 No Ball + Four', runs: 5, four: true, six: false, bye: 0, leg_bye: 0, noball: 1, noball_runs: 1, is_wicket: false, ball: true, out: false },
  lb2: { id: 30, name: '2 Leg Bye', runs: 0, four: false, six: false, bye: 0, leg_bye: 2, noball: 0, noball_runs: 0, is_wicket: false, ball: true, out: false },
  pen: { id: 50, name: '5 Penalty', runs: 0, four: false, six: false, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: false, ball: false, out: false },
  caught: { id: 54, name: 'Catch Out', runs: 0, four: false, six: false, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: true, ball: true, out: true },
  bowled: { id: 79, name: 'Clean Bowled', runs: 0, four: false, six: false, bye: 0, leg_bye: 0, noball: 0, noball_runs: 0, is_wicket: true, ball: true, out: true },
};
type ScoreKey = keyof typeof SCORES;

const IND = 10;
const AUS = 20;
const lineup = [player(1, 'Asha Rao', IND), player(2, 'Bina Shah', IND), player(3, 'Chitra Iyer', IND), player(11, 'Dan Cole', AUS), player(12, 'Eli Park', AUS)];

let ballId = 1000;
function ball(over: number, score: ScoreKey, extra: Record<string, unknown> = {}) {
  ballId += 1;
  return {
    id: ballId,
    team_id: IND,
    ball: over,
    scoreboard: 'S1',
    batsman_one_on_creeze_id: 1,
    batsman_two_on_creeze_id: 2,
    batsman_id: 1,
    bowler_id: 11,
    batsmanout_id: null,
    catchstump_id: null,
    runout_by_id: null,
    batsman: lineup[0],
    bowler: lineup[3],
    score: SCORES[score],
    updated_at: '2026-12-13T16:05:00.000000Z',
    ...extra,
  };
}

function fixture(over: Record<string, unknown> = {}) {
  return {
    resource: 'fixtures',
    id: 555,
    league_id: 3,
    season_id: 1715,
    round: '1st T20I',
    localteam_id: IND,
    visitorteam_id: AUS,
    starting_at: '2026-12-13T16:00:00.000000Z',
    type: 'T20I',
    status: '1st Innings',
    note: null,
    toss_won_team_id: AUS,
    elected: 'bowling',
    winner_team_id: null,
    draw_noresult: null,
    super_over: false,
    rpc_overs: null,
    rpc_target: null,
    localteam: team(IND, 'India', 'IND'),
    visitorteam: team(AUS, 'Australia', 'AUS'),
    league: { id: 3, name: 'Twenty20 International', code: 'T20I', image_path: null, type: 'phase' },
    season: { id: 1715, league_id: 3, name: '2026', code: '2026' },
    venue: { id: 7, name: 'Eden Gardens', city: 'Kolkata' },
    runs: [{ team_id: IND, inning: 1, score: 0, wickets: 0, overs: 0 }],
    batting: [],
    bowling: [],
    scoreboards: [],
    lineup,
    balls: [],
    ...over,
  };
}

const parse = (raw: unknown) => smFixtureSchema.parse(raw);

describe('Sportmonks score types', () => {
  it('splits the quirky score types into bat runs and extras', () => {
    const s = (k: ScoreKey) => splitScore(smScoreSchema.parse(SCORES[k]));
    expect(s('four')).toMatchObject({ runsBat: 4, isLegal: true });
    expect(s('wide')).toMatchObject({ runsBat: 0, isLegal: false, extras: { wides: 1 } });
    // Byes off a wide are all wides.
    expect(s('wide4b')).toMatchObject({ runsBat: 0, isLegal: false, extras: { wides: 5, byes: 0 } });
    // Sportmonks flags a no-ball as `ball: true`; it is still not a legal delivery.
    expect(s('nbFour')).toMatchObject({ runsBat: 4, isLegal: false, extras: { noBalls: 1 } });
    expect(s('lb2')).toMatchObject({ runsBat: 0, isLegal: true, extras: { legByes: 2 } });
    expect(s('pen')).toMatchObject({ isDelivery: false, extras: { penalty: 5 } });
  });
});

describe('normalizeFixture / normalizeBalls', () => {
  it('builds a live match whose ball-by-ball adds up to the score', () => {
    const balls = [
      ball(0.1, 'four'),
      ball(0.2, 'wide'),
      ball(0.2, 'one'),
      ball(0.3, 'nbFour', { batsman_id: 2, batsman: lineup[1] }),
      ball(0.3, 'lb2', { batsman_id: 2, batsman: lineup[1] }),
      ball(0.4, 'caught', { batsmanout_id: 1, catchstump_id: 12 }),
      ball(0.5, 'six', { batsman_id: 3, batsman: lineup[2], batsman_one_on_creeze_id: 3 }),
      ball(0.5, 'pen'),
    ];
    // Penalty runs count in the total: 19 off the bat and extras, plus 5.
    const fx = parse(fixture({ balls, runs: [{ team_id: IND, inning: 1, score: 24, wickets: 1, overs: 0.5 }] }));
    const m = normalizeFixture(fx);
    expect(m).toMatchObject({
      providerId: 'sm:555',
      source: 'live',
      status: 'LIVE',
      format: 'T20',
      title: 'India vs Australia, 1st T20I, Twenty20 International 2026',
      seriesProviderId: 'sm:season:1715',
      toss: { winnerKey: 'australia', decision: 'BOWL' },
      statusText: 'Australia won the toss and elected to bowl',
      result: null,
    });
    expect(m.innings[0]).toMatchObject({ number: 1, battingTeamKey: 'india', bowlingTeamKey: 'australia', runs: 24, wickets: 1, balls: 5, allottedBalls: 120, isComplete: false });

    const ev = normalizeBalls(fx);
    expect(ev).toHaveLength(7); // the penalty row is not a delivery: its runs go onto the 0.5 six
    expect(ev.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // ballInOver counts legal balls after the delivery; extras repeat the number.
    expect(ev.map((b) => b.ballInOver)).toEqual([1, 1, 2, 2, 3, 4, 5]);
    expect(ev.at(-1)?.scoreAfter).toEqual({ runs: 24, wickets: 1, balls: 5 });
    expect(ev.at(-1)).toMatchObject({ totalRuns: 11, extras: { penalty: 5 }, commentary: 'Dan Cole to Chitra Iyer, SIX!, 5 penalty runs.' });
    expect(ev[0]).toMatchObject({ batterId: 'sm:1', bowlerId: 'sm:11', nonStrikerId: 'sm:2', isBoundary: true });
    expect(ev[5]?.wicket).toEqual({ kind: 'CAUGHT', playerOutId: 'sm:1', playerOutName: 'Asha Rao', fielderName: 'Eli Park' });
    const d = deriveInnings(ev);
    expect({ runs: d.runs, wickets: d.wickets, balls: d.balls }).toEqual({ runs: 24, wickets: 1, balls: 5 });
  });

  it('orders late-entered balls and holds back everything after a missing ball', () => {
    const [b1, b2, b3, b4] = [ball(0.1, 'one'), ball(0.2, 'four'), ball(0.3, 'dot'), ball(0.4, 'six')];
    // 0.2 is typed in late, so it carries the newest id.
    const late = { ...b2, id: 99_999 };
    const gap = normalizeBalls(parse(fixture({ balls: [b1, b3, b4] })));
    expect(gap.map((b) => `${b.over}.${b.ballInOver}`)).toEqual(['0.1']);

    const filled = normalizeBalls(parse(fixture({ balls: [b1, b3, b4, late] })));
    expect(filled.map((b) => b.ballInOver)).toEqual([1, 2, 3, 4]);
    expect(filled.map((b) => b.scoreAfter.runs)).toEqual([1, 5, 5, 11]);
    expect(filled.map((b) => b.seq)).toEqual([1, 2, 3, 4]);

    // A wide bowled before 0.3 carries the number 0.3; typed in after 0.3, it still comes first.
    const lateWide = ball(0.3, 'wide');
    const withWide = normalizeBalls(parse(fixture({ balls: [b1, late, b3, lateWide, b4] })));
    expect(withWide.map((b) => `${b.ballInOver}${b.isLegal ? '' : 'w'}`)).toEqual(['1', '2', '2w', '3', '4']);
    expect(withWide.map((b) => b.scoreAfter.runs)).toEqual([1, 5, 6, 6, 12]);

    // A penalty typed in as a row of its own lands on the next delivery, so the running score has it.
    const withPenalty = normalizeBalls(parse(fixture({ balls: [b1, late, ball(0.3, 'pen'), b3, b4] })));
    expect(withPenalty.map((b) => [b.ballInOver, b.extras.penalty, b.scoreAfter.runs])).toEqual([[1, 0, 1], [2, 0, 5], [3, 5, 10], [4, 0, 16]]);
    expect(withPenalty[2]?.commentary).toBe('Dan Cole to Asha Rao, 5 penalty runs.');

    // Once the innings is over, whatever exists is released.
    expect(normalizeBalls(parse(fixture({ balls: [b1, b3, b4], status: 'Finished' })))).toHaveLength(3);
    const secondStarted = parse(fixture({ balls: [b1, b3, b4], runs: [{ team_id: IND, inning: 1, score: 7, wickets: 0, overs: 20 }, { team_id: AUS, inning: 2, score: 0, wickets: 0, overs: 0 }] }));
    expect(normalizeBalls(secondStarted)).toHaveLength(3);
  });

  it('writes factual commentary only', () => {
    const fx = parse(fixture({ balls: [ball(0.1, 'four'), ball(0.2, 'nbFour'), ball(0.2, 'caught', { batsmanout_id: 1, catchstump_id: 12 }), ball(0.3, 'dot')] }));
    expect(normalizeBalls(fx).map(describeBall)).toEqual([
      'Dan Cole to Asha Rao, FOUR!',
      'Dan Cole to Asha Rao, no-ball, FOUR!',
      'Dan Cole to Asha Rao, OUT! Asha Rao caught by Eli Park.',
      'Dan Cole to Asha Rao, no run.',
    ]);
  });

  it('reads results, abandonments, no results and rain-revised targets', () => {
    const done = normalizeFixture(
      parse(
        fixture({
          status: 'Finished',
          note: 'Australia won by 6 wickets (with 4 balls remaining)`',
          winner_team_id: AUS,
          runs: [
            { team_id: IND, inning: 1, score: 150, wickets: 7, overs: 20 },
            { team_id: AUS, inning: 2, score: 151, wickets: 4, overs: 19.2 },
          ],
        }),
      ),
    );
    expect(done.status).toBe('COMPLETED');
    expect(done.statusText).toBe('Australia won by 6 wickets (with 4 balls remaining)');
    expect(done.result).toEqual({ type: 'WIN', winnerKey: 'australia', margin: { value: 6, unit: 'WICKETS' }, method: null, superOver: false, confident: true });
    expect(done.innings.map((i) => [i.battingTeamKey, i.target, i.isComplete])).toEqual([
      ['india', null, true],
      ['australia', 151, true],
    ]);

    const aban = normalizeFixture(parse(fixture({ status: 'Aban.', note: 'No result', runs: [{ team_id: IND, inning: 1, score: 99, wickets: 2, overs: 11 }] })));
    expect([aban.status, aban.result?.type]).toEqual(['ABANDONED', 'NO_RESULT']);
    const washed = normalizeFixture(parse(fixture({ status: 'Aban.', note: 'Match abandoned without a ball bowled', runs: [] })));
    expect(washed.result?.type).toBe('ABANDONED');

    const dls = normalizeFixture(
      parse(
        fixture({
          status: '2nd Innings',
          rpc_target: 120,
          rpc_overs: 15,
          runs: [
            { team_id: IND, inning: 1, score: 160, wickets: 5, overs: 20 },
            { team_id: AUS, inning: 2, score: 40, wickets: 1, overs: 5 },
          ],
        }),
      ),
    );
    expect(dls.innings[1]).toMatchObject({ target: 120, allottedBalls: 90, isComplete: false });

    const upcoming = normalizeFixture(parse(fixture({ status: 'NS', toss_won_team_id: null, elected: null, runs: [] })));
    expect([upcoming.status, upcoming.statusText]).toEqual(['UPCOMING', 'Match not started']);
    expect(normalizeFixture(parse(fixture({ status: 'NS', runs: [] }))).status).toBe('TOSS');
    expect(normalizeFixture(parse(fixture({ status: 'Innings Break' }))).status).toBe('INNINGS_BREAK');
    expect(normalizeFixture(parse(fixture({ status: 'Int.' }))).status).toBe('RAIN_DELAY');
  });

  it('builds the scorecard from batting, bowling and extras', () => {
    const fx = parse(
      fixture({
        runs: [{ team_id: IND, inning: 1, score: 30, wickets: 1, overs: 4 }],
        batting: [
          { scoreboard: 'S1', sort: 2, team_id: IND, player_id: 2, ball: 10, score: 18, four_x: 2, six_x: 1, wicket_id: 84, fow_score: 0, fow_balls: 0, active: true },
          { scoreboard: 'S1', sort: 1, team_id: IND, player_id: 1, ball: 12, score: 10, four_x: 1, six_x: 0, wicket_id: 54, bowling_player_id: 11, catch_stump_player_id: 12, fow_score: 22, fow_balls: 3.2 },
        ],
        bowling: [{ scoreboard: 'S1', sort: 1, team_id: AUS, player_id: 11, overs: 2.4, medians: 0, runs: 17, wickets: 1, wide: 1, noball: 0 }],
        scoreboards: [{ team_id: IND, type: 'extra', scoreboard: 'S1', wide: 1, noball_runs: 0, noball_balls: 0, bye: 1, leg_bye: 0, penalty: 0, total: 0, overs: 0, wickets: 0 }],
      }),
    );
    const inn = normalizeFixture(fx).innings[0];
    expect(inn?.batting.map((b) => [b.name, b.runs, b.dismissal])).toEqual([
      ['Asha Rao', 10, 'c Eli Park b Dan Cole'],
      ['Bina Shah', 18, null],
    ]);
    expect(inn?.bowling[0]).toMatchObject({ playerId: 'sm:11', name: 'Dan Cole', balls: 16, runs: 17, wickets: 1 });
    expect(inn?.extras).toEqual({ wides: 1, noBalls: 0, byes: 1, legByes: 0, penalty: 0, total: 2 });
    expect(inn?.fallOfWickets).toEqual([{ wicket: 1, runs: 22, balls: 20, playerId: 'sm:1', playerName: 'Asha Rao' }]);
  });

  it('reads roles from the lineup: today\'s keeper, and allrounders by where they bat', () => {
    // Shaped like a real BBL lineup: "Wicketkeeper" also tags batters who don't keep today,
    // every allrounder bowls, and late changes are listed after the substitute.
    const as = (p: ReturnType<typeof player>, position: string, flags: { wicketkeeper?: boolean; substitution?: boolean } = {}) => ({ ...p, position: { name: position }, lineup: { ...p.lineup, ...flags } });
    const xi = [
      as(player(31, 'Keeper By Trade', AUS), 'Wicketkeeper'),
      as(player(32, 'Top Allrounder', AUS), 'Allrounder'),
      as(player(33, 'Opening Bat', AUS), 'Batsman'),
      as(player(34, 'Four', AUS), 'Batsman'),
      as(player(35, 'Five', AUS), 'Batsman'),
      as(player(36, 'Six Listed Bats Eighth', AUS), 'Allrounder'),
      as(player(37, 'Seven', AUS), 'Bowler'),
      as(player(38, 'Lower Allrounder', AUS), 'Allrounder'),
      as(player(39, 'Nine', AUS), 'Bowler'),
      as(player(40, 'Ten', AUS), 'Bowler'),
      as(player(41, 'Keeper Today', AUS), 'Wicketkeeper', { wicketkeeper: true, substitution: true }),
      as(player(42, 'Late Change Opener', AUS), 'Allrounder'),
      as(player(43, 'Late Change Tail', AUS), 'Allrounder'),
    ];
    const roles = (fx: ReturnType<typeof parse>) =>
      Object.fromEntries(squadsFromLineup(fx).flatMap((s) => s.players).map((p) => [p.name, p.role]));

    // Before the start only the lineup order is known.
    const pre = roles(parse(fixture({ status: 'NS', lineup: xi, runs: [] })));
    expect(pre).toMatchObject({
      'Keeper By Trade': 'BATTER',
      'Keeper Today': 'WK_BATTER',
      'Top Allrounder': 'BAT_ALLROUNDER',
      'Six Listed Bats Eighth': 'BAT_ALLROUNDER',
      'Lower Allrounder': 'BOWL_ALLROUNDER',
      'Late Change Opener': 'BAT_ALLROUNDER', // listed after the substitute: no place known yet
      Seven: 'BOWLER',
    });

    // Once they've batted the card decides; anyone still to come bats below the eight already used.
    const card = [42, 31, 32, 33, 34, 35, 37, 36].map((id, i) => ({ scoreboard: 'S1', sort: i + 1, team_id: AUS, player_id: id, ball: 10, score: 10, four_x: 0, six_x: 0, wicket_id: 54, fow_score: 0, fow_balls: 0 }));
    const superOver = { scoreboard: 'S3', sort: 1, team_id: AUS, player_id: 38, ball: 3, score: 9, four_x: 1, six_x: 0, wicket_id: 84, fow_score: 0, fow_balls: 0 };
    const after = roles(parse(fixture({ lineup: xi, batting: [...card, superOver], runs: [{ team_id: AUS, inning: 1, score: 150, wickets: 7, overs: 20 }] })));
    expect(after).toMatchObject({
      'Late Change Opener': 'BAT_ALLROUNDER',
      'Six Listed Bats Eighth': 'BOWL_ALLROUNDER',
      'Lower Allrounder': 'BOWL_ALLROUNDER', // batted only in the super over
      'Top Allrounder': 'BAT_ALLROUNDER',
      'Late Change Tail': 'BOWL_ALLROUNDER',
    });

    // Without a lineup (season squads, player pages) the position alone decides.
    expect(roleOf(smPlayerSchema.parse({ ...xi[0], lineup: null }))).toBe('WK_BATTER');
    expect(roleOf(smPlayerSchema.parse({ ...xi[7], lineup: null }))).toBe('BAT_ALLROUNDER');
  });

  it('moves the fingerprint with every new ball', () => {
    const a = tickOf(parse(fixture({ balls: [ball(0.1, 'dot')] })));
    const b = tickOf(parse(fixture({ balls: [ball(0.1, 'dot'), ball(0.2, 'dot')] })));
    expect(a.phase).toBe('live');
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(parseSmId('sm:555')).toBe(555);
    expect(parseSmId('3f2a-uuid')).toBeNull();
  });
});

// ── Client + provider over a fake HTTP layer ──
type Handler = (path: string, url: URL) => { status?: number; body?: unknown; headers?: Record<string, string> };

function fakeFetch(handler: Handler) {
  const calls: URL[] = [];
  const impl = ((input: URL | string) => {
    const url = new URL(String(input));
    calls.push(url);
    const path = url.pathname.replace(/^\/api\/v2\.0\//, '');
    const { status = 200, body, headers = {} } = handler(path, url);
    return Promise.resolve(new Response(JSON.stringify(body ?? {}), { status, headers: { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '170', ...headers } }));
  }) as typeof fetch;
  return { impl, calls };
}

function provider(fetchImpl: typeof fetch, breaker = new CircuitBreaker(3, 60_000)) {
  const client = new SportmonksClient({ baseUrl: 'https://sm.example.test/api/v2.0', token: TOKEN, timeoutMs: 1000, redis: getRedis(), breaker, fetchImpl });
  return new SportmonksProvider(client, { pastDays: 1, aheadDays: 7, now: () => new Date('2026-12-13T12:00:00Z') });
}

describe('SportmonksProvider over a fake API', () => {
  it('loads live fixtures in one call and counts usage without leaking the token', async () => {
    const { impl, calls } = fakeFetch((path) => (path === 'livescores' ? { body: { data: [fixture({ balls: [ball(0.1, 'four')] })] } } : { status: 404 }));
    const sm = provider(impl);
    const live = await sm.getLiveFixtures();
    expect(live).toHaveLength(1);
    expect(live[0]?.match.providerId).toBe('sm:555');
    expect(live[0]?.balls).toHaveLength(1);
    expect(calls[0]?.searchParams.get('include')).toContain('balls');
    expect(sm.rateRemaining).toBe(170);
    const usage = await readSportmonksUsage(getRedis());
    expect(usage).toMatchObject({ callsThisHour: 1, byEndpoint: { livescores: 1 }, rateLimit: { limit: 180, remaining: 170 }, circuit: { state: 'CLOSED' } });

    const err = await sm.getMatchDetail('sm:999').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe('NOT_FOUND');
    expect((err as Error).message).not.toContain(TOKEN);
    await expect(sm.getMatchDetail('cricapi-uuid')).rejects.toMatchObject({ kind: 'NOT_FOUND' });
  });

  it('pages the fixture window and maps rate limiting and outages', async () => {
    const { impl, calls } = fakeFetch((_path, url) => {
      const page = Number(url.searchParams.get('page'));
      return { body: { data: [fixture({ id: 600 + page, status: 'NS', runs: [] })], meta: { current_page: page, last_page: 2 } } };
    });
    const list = await provider(impl).getMatches();
    expect(list.map((m) => m.providerId)).toEqual(['sm:601', 'sm:602']);
    expect(calls[0]?.searchParams.get('filter[starts_between]')).toBe('2026-12-12,2026-12-20');

    const limited = fakeFetch(() => ({ status: 429 }));
    await expect(provider(limited.impl).getLiveFixtures()).rejects.toMatchObject({ kind: 'BUDGET_EXHAUSTED' });
    const down = fakeFetch(() => ({ status: 503 }));
    await expect(provider(down.impl).getLiveFixtures()).rejects.toMatchObject({ kind: 'UNAVAILABLE' });
    expect(down.calls).toHaveLength(3); // retried twice
  });

  it('uses the playing XIs for squads and season squads before they are named', async () => {
    const withXi = fakeFetch(() => ({ body: { data: fixture() } }));
    const squads = await provider(withXi.impl).getSquads({ providerId: 'sm:555', seriesProviderId: null });
    expect(squads.map((s) => [s.team.key, s.players.length])).toEqual([
      ['india', 3],
      ['australia', 2],
    ]);

    const noXi = fakeFetch((path) =>
      path.startsWith('teams/')
        ? { body: { data: { ...team(Number(path.split('/')[1]), path.includes(`/${IND}/`) ? 'India' : 'Australia', 'X'), squad: [player(7, 'Squad Player', 0)] } } }
        : { body: { data: fixture({ lineup: [] }) } },
    );
    const season = await provider(noXi.impl).getSquads({ providerId: 'sm:555', seriesProviderId: null });
    expect(season.map((s) => s.team.key)).toEqual(['india', 'australia']);
    expect(noXi.calls.map((c) => c.pathname)).toContain('/api/v2.0/teams/10/squad/1715');
  });

  it('sums career rows per format', async () => {
    const careers = [
      { type: 'T20I', batting: { matches: 10, innings: 10, runs_scored: 300, not_outs: 2, highest_inning_score: 80, balls_faced: 200, four_x: 30, six_x: 10, hundreds: 0, fifties: 2 }, bowling: null },
      { type: 'T20', batting: { matches: 5, innings: 5, runs_scored: 100, not_outs: 0, highest_inning_score: 101, balls_faced: 100, four_x: 10, six_x: 5, hundreds: 1, fifties: 0 }, bowling: { matches: 5, innings: 4, overs: 10.3, medians: 0, runs: 90, wickets: 6, five_wickets: 0, ten_wickets: 0 } },
      { type: '', batting: { matches: 1, innings: 1, runs_scored: 5, not_outs: 0, highest_inning_score: 5, balls_faced: 5, four_x: 0, six_x: 0, hundreds: 0, fifties: 0 }, bowling: null },
    ];
    const { impl } = fakeFetch(() => ({ body: { data: { ...player(1, 'Asha Rao', IND), dateofbirth: '1999-04-01', career: careers } } }));
    const p = await provider(impl).getPlayerStats('sm:1');
    expect(p.playerId).toBe('sm:1');
    expect(p.dateOfBirth?.toISOString()).toBe('1999-04-01T00:00:00.000Z');
    expect(p.stats.batting.T20).toMatchObject({ matches: 15, runs: 400, highScore: 101, average100: 3077, strikeRate100: 13333, hundreds: 1, fifties: 2 });
    expect(p.stats.bowling.T20).toMatchObject({ balls: 63, runs: 90, wickets: 6, economy100: 857 });
    expect(p.stats.batting.ODI).toBeUndefined();
  });
});

describe('sportmonksTick', () => {
  const T0 = Date.parse('2026-12-13T16:10:00Z');
  const liveRuns = [{ team_id: IND, inning: 1, score: 5, wickets: 0, overs: 0.2 }];

  it('syncs live balls, skips unchanged polls and finalizes a match that left the feed', async () => {
    let liveBalls = [ball(0.1, 'four'), ball(0.2, 'one')];
    let inFeed = true;
    const finished = () =>
      fixture({
        status: 'Finished',
        note: 'India won by 10 runs',
        winner_team_id: IND,
        balls: liveBalls,
        runs: [
          { team_id: IND, inning: 1, score: 170, wickets: 5, overs: 20 },
          { team_id: AUS, inning: 2, score: 160, wickets: 8, overs: 20 },
        ],
      });
    // A big plan: 2,000 calls an hour per endpoint, so livescores alone runs at the 3s floor.
    const big = { 'x-ratelimit-limit': '2000', 'x-ratelimit-remaining': '1990' };
    const { impl, calls } = fakeFetch((path) => {
      if (path === 'livescores') return { headers: big, body: { data: inFeed ? [fixture({ balls: liveBalls, runs: liveRuns })] : [] } };
      if (path === 'fixtures') return { headers: big, body: { data: [], meta: { current_page: 1, last_page: 1 } } };
      if (path === 'fixtures/555') return { headers: big, body: { data: finished() } };
      return { status: 404 };
    });
    const sm = provider(impl);
    let now = T0;

    await sportmonksTick(sm, now);
    let match = await Match.findOne({ 'providerRef.id': 'sm:555' }).lean();
    expect(match).toMatchObject({ status: 'LIVE', source: 'live' });
    expect(match?.currentState).toMatchObject({ runs: 5, balls: 2 });
    expect(await BallEventModel.countDocuments({ matchId: match?._id })).toBe(2);
    expect(Number(await getRedis().get('poll:sm:next'))).toBe(now + 3_000);

    // Same feed again: nothing rewritten, only marked fresh. No detail calls on a big plan.
    now += 3_000;
    const before = match;
    await sportmonksTick(sm, now);
    match = await Match.findOne({ 'providerRef.id': 'sm:555' }).lean();
    expect(match?.currentState).toEqual(before?.currentState);
    expect(await BallEventModel.countDocuments({ matchId: match?._id })).toBe(2);
    await sportmonksTick(sm, now + 1_500);
    expect(calls.filter((c) => c.pathname.endsWith('/fixtures/555'))).toHaveLength(0);

    // A new ball arrives.
    liveBalls = [...liveBalls, ball(0.3, 'six')];
    now += 3_000;
    await sportmonksTick(sm, now);
    expect(await BallEventModel.countDocuments({ matchId: match?._id })).toBe(3);

    // The match leaves the live feed: half way to the next livescores call it is fetched in
    // full once and finalized.
    inFeed = false;
    now += 3_000;
    await sportmonksTick(sm, now);
    expect((await Match.findOne({ 'providerRef.id': 'sm:555' }).lean())?.status).toBe('LIVE');
    now += 1_500;
    await sportmonksTick(sm, now);
    match = await Match.findOne({ 'providerRef.id': 'sm:555' }).lean();
    expect(match).toMatchObject({ status: 'COMPLETED', result: { type: 'WIN', winnerKey: 'india', confident: true } });
    expect(calls.filter((c) => c.pathname.endsWith('/fixtures/555'))).toHaveLength(1);
    // Nothing live or about to start any more: idle pace.
    now += 1_500;
    await sportmonksTick(sm, now);
    expect(Number(await getRedis().get('poll:sm:next'))).toBe(now + env.SPORTMONKS_IDLE_POLL_MS);
    expect(calls.filter((c) => c.pathname.endsWith('/fixtures/555'))).toHaveLength(1);
  });

  it('paces a 180-an-hour plan and fills the gap from the fixtures endpoint', async () => {
    let liveBalls = [ball(0.1, 'four'), ball(0.2, 'one')];
    const small = { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '150' };
    const { impl, calls } = fakeFetch((path) => {
      if (path === 'livescores') return { headers: small, body: { data: [fixture({ balls: liveBalls, runs: liveRuns })] } };
      if (path === 'fixtures') return { headers: small, body: { data: [], meta: { current_page: 1, last_page: 1 } } };
      if (path === 'fixtures/555') return { headers: small, body: { data: fixture({ balls: liveBalls, runs: liveRuns }) } };
      return { status: 404 };
    });
    const sm = provider(impl);
    await sportmonksTick(sm, T0);
    // 3,600s / 180 calls, plus 10% headroom.
    expect(Number(await getRedis().get('poll:sm:next'))).toBe(T0 + 22_000);
    expect(Number(await getRedis().get('poll:sm:detail-next'))).toBe(T0 + 11_000);

    // Before the half-way point nothing is called.
    await sportmonksTick(sm, T0 + 5_000);
    expect(calls.filter((c) => c.pathname.endsWith('/fixtures/555'))).toHaveLength(0);

    // Half way, a new ball is picked up through fixtures/{id}.
    liveBalls = [...liveBalls, ball(0.3, 'six')];
    await sportmonksTick(sm, T0 + 11_000);
    expect(calls.filter((c) => c.pathname.endsWith('/fixtures/555'))).toHaveLength(1);
    const match = await Match.findOne({ 'providerRef.id': 'sm:555' }).lean();
    expect(await BallEventModel.countDocuments({ matchId: match?._id })).toBe(3);
    expect(calls.filter((c) => c.pathname.endsWith('/livescores'))).toHaveLength(1);
  });

  it('follows a match about to start, sees the toss livescores leaves out, and crawls when the hour is used up', async () => {
    let tossDone = false;
    const ns = () => fixture({ status: 'NS', runs: [], toss_won_team_id: tossDone ? AUS : null, elected: tossDone ? 'bowling' : null, starting_at: '2026-12-13T16:20:00.000000Z' });
    const { impl, calls } = fakeFetch((path) => {
      if (path === 'livescores') return { headers: { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '100' }, body: { data: [] } };
      if (path === 'fixtures') return { body: { data: [ns()], meta: { current_page: 1, last_page: 1 } } };
      if (path === 'fixtures/555') return { body: { data: ns() } };
      return { status: 404 };
    });
    const sm = provider(impl);
    await sportmonksTick(sm, T0);
    expect(await Match.countDocuments({ 'providerRef.id': 'sm:555', status: 'UPCOMING' })).toBe(1);
    expect(Number(await getRedis().get('poll:sm:next'))).toBe(T0 + 22_000);

    // Half way: the match isn't in the live feed, so it is looked up directly. The toss is in.
    tossDone = true;
    await sportmonksTick(sm, T0 + 11_000);
    expect(await Match.findOne({ 'providerRef.id': 'sm:555' }).lean()).toMatchObject({ status: 'TOSS', toss: { winnerKey: 'australia', decision: 'BOWL' } });
    // Once tossed, it counts as started and is refreshed on every detail turn, so it never goes stale.
    await sportmonksTick(sm, T0 + 22_000);
    await sportmonksTick(sm, T0 + 33_000);
    expect(calls.filter((c) => c.pathname.endsWith('/fixtures/555'))).toHaveLength(2);

    const { impl: spent } = fakeFetch((path) =>
      path === 'livescores' ? { headers: { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '4' }, body: { data: [fixture()] } } : { body: { data: [] } },
    );
    await getRedis().del('poll:sm:next');
    await sportmonksTick(provider(spent), T0 + 30_000);
    expect(Number(await getRedis().get('poll:sm:next'))).toBe(T0 + 30_000 + 300_000);
  });

  it('switches squads to the playing XIs once named, opens player markets from them and suspends them on a late change', async () => {
    let xi: Array<ReturnType<typeof player>> = [];
    const named = [...lineup, player(4, 'Dev Nair', IND), player(5, 'Esha Roy', IND), player(13, 'Finn Hale', AUS), player(14, 'Gus Lowe', AUS), player(15, 'Hal Moss', AUS)];
    const ns = () => fixture({ status: 'NS', runs: [], toss_won_team_id: AUS, elected: 'bowling', starting_at: '2026-12-13T16:20:00.000000Z', lineup: xi });
    const { impl } = fakeFetch((path) => {
      if (path === 'livescores') return { body: { data: [] } };
      if (path === 'fixtures') return { body: { data: [ns()], meta: { current_page: 1, last_page: 1 } } };
      if (path === 'fixtures/555') return { body: { data: ns() } };
      const squad = /^teams\/(\d+)\/squad\/1715$/.exec(path);
      if (squad) {
        const id = Number(squad[1]);
        const players = [...named.filter((p) => p.lineup.team_id === id), player(90 + id, 'Not Picked', id)].map((p) => ({ ...p, lineup: null }));
        return { body: { data: { ...team(id, id === IND ? 'India' : 'Australia', 'X'), squad: players } } };
      }
      return { status: 404 };
    });
    const sm = provider(impl);
    const markets = async (id: string) => new Map((await Market.find({ matchId: id }).lean()).map((m) => [m.key, m]));

    // Tossed, XIs not named yet: season squads for the Teams tab, but no player markets from them.
    await sportmonksTick(sm, T0);
    const matchId = (await Match.findOne({ 'providerRef.id': 'sm:555' }).lean())!._id.toString();
    const season = await sm.getSquads({ providerId: 'sm:555', seriesProviderId: null });
    expect(season.map((s) => [s.players.length, s.lineup ?? false])).toEqual([[6, false], [6, false]]);
    await Match.updateOne({ _id: matchId }, { $set: { squads: season.map((s) => ({ teamKey: s.team.key, players: s.players })), squadsSyncedAt: new Date() } });
    await reevaluateMatch(matchId);
    let m = await markets(matchId);
    expect(m.get('MATCH_WINNER')?.status).toBe('OPEN');
    expect(m.has('TOP_BATSMAN:india')).toBe(false);

    // The XIs come out: the next detail turn swaps them in (no extra call) and the player markets open.
    xi = named;
    await sportmonksTick(sm, T0 + 11_000);
    const doc = (await Match.findById(matchId).lean())!;
    expect(doc.squads.map((s) => s.lineup)).toEqual([true, true]);
    expect(doc.squads.flatMap((s) => s.players.map((p) => p.name))).not.toContain('Not Picked');
    m = await markets(matchId);
    const top = m.get('TOP_BATSMAN:india');
    expect(top?.status).toBe('OPEN');
    expect(top?.selections.map((s) => s.id).sort()).toEqual(['sm:1', 'sm:2', 'sm:3', 'sm:4', 'sm:5']);

    // A late change leaves a priced player out: the market stops taking bets rather than price him at the maximum.
    xi = named.map((p) => (p.id === 5 ? player(6, 'Late Swap', IND) : p));
    await sportmonksTick(sm, T0 + 22_000);
    await sportmonksTick(sm, T0 + 33_000);
    m = await markets(matchId);
    expect(m.get('TOP_BATSMAN:india')).toMatchObject({ status: 'SUSPENDED', suspendReason: 'NO_PRICE' });
    expect(m.get('TOP_BATSMAN:australia')?.status).toBe('OPEN');
  });

  it('fills in a wicket the feed completes later, without re-sending balls that did not change', async () => {
    const sub = getRedis().duplicate();
    const sent: string[] = [];
    sub.on('message', (_channel: string, msg: string) => sent.push((JSON.parse(msg) as { ball: { commentary: string } }).ball.commentary));
    await sub.subscribe('bus:match.ball');
    // Sportmonks types the catcher in a minute or so after the wicket ball itself.
    const first = ball(0.1, 'dot');
    const wicket = ball(0.2, 'caught');
    const live = () => fixture({ runs: [{ team_id: IND, inning: 1, score: 0, wickets: 1, overs: 0.2 }], balls: [first, wicket] });
    const { impl } = fakeFetch((path) => (path === 'livescores' ? { body: { data: [live()] } } : { body: { data: [] } }));
    const sm = provider(impl);
    const settle = () => new Promise((r) => setTimeout(r, 150));

    await sportmonksTick(sm, T0);
    await settle();
    expect(sent).toEqual(['Dan Cole to Asha Rao, no run.', 'Dan Cole to Asha Rao, OUT! Asha Rao caught.']);

    Object.assign(wicket, { batsmanout_id: 1, catchstump_id: 12 });
    await sportmonksTick(sm, T0 + 22_000);
    await settle();
    expect(sent.slice(2)).toEqual(['Dan Cole to Asha Rao, OUT! Asha Rao caught by Eli Park.']);
    const stored = await BallEventModel.findOne({ seq: 2 }).lean();
    expect(stored).toMatchObject({ commentary: 'Dan Cole to Asha Rao, OUT! Asha Rao caught by Eli Park.', wicket: { fielderName: 'Eli Park' } });

    // Nothing new: the next polls and a forced re-sync send nothing.
    await sportmonksTick(sm, T0 + 44_000);
    const [again] = await sm.getLiveFixtures();
    await syncMatch(again!.match, { balls: again!.balls });
    await settle();
    expect(sent).toHaveLength(3);
    await sub.quit();
  });

  it('notes when penalty runs only the scorecard has turned up, and drops the note once a delivery carries them', async () => {
    // As in a real SA v BAN T20I: penalty runs on the scorecard extras, with no ball row for them.
    const batting = [{ scoreboard: 'S1', sort: 1, team_id: IND, player_id: 1, ball: 8, score: 8, four_x: 0, six_x: 0, wicket_id: 84, fow_score: 0, fow_balls: 0, active: true }];
    const extras = (penalty: number) => [{ team_id: IND, type: 'extra', scoreboard: 'S1', wide: 0, noball_runs: 0, noball_balls: 0, bye: 0, leg_bye: 0, penalty, total: 0, overs: 0, wickets: 0 }];
    const over1 = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6].map((o) => ball(o, 'one'));
    const sync = async (balls: ReturnType<typeof ball>[], score: number, overs: number, penalty: number) => {
      const fx = parse(fixture({ balls, batting, scoreboards: extras(penalty), runs: [{ team_id: IND, inning: 1, score, wickets: 0, overs }] }));
      await syncMatch(normalizeFixture(fx), { balls: normalizeBalls(fx) });
      return (await Match.findOne({ 'providerRef.id': 'sm:555' }).lean())!.penaltyMarks;
    };

    expect(await sync(over1.slice(0, 2), 2, 0.2, 0)).toEqual([]);
    // 5 penalty runs show on the scorecard by the time 0.4 is in, and weren't there at 0.2.
    expect(await sync(over1.slice(0, 4), 9, 0.4, 5)).toEqual([{ innings: 1, from: 2, to: 4, runs: 5 }]);
    expect(await sync(over1, 11, 1, 5)).toEqual([{ innings: 1, from: 2, to: 4, runs: 5 }]);
    // The scorer then types them in as a row of their own: the next delivery carries them.
    const placed = [...over1, ball(1.1, 'pen'), ball(1.1, 'dot')];
    expect(await sync(placed, 11, 1.1, 5)).toEqual([]);
    // A match synced before these notes existed has no history: the window starts at ball 0.
    await Match.updateOne({ 'providerRef.id': 'sm:555' }, { $unset: { penaltyMarks: 1 } });
    expect(await sync([...placed, ball(1.2, 'dot')], 16, 1.2, 10)).toEqual([{ innings: 1, from: 0, to: 8, runs: 5 }]);
  });

  it('backs off when rate limited', async () => {
    const { impl, calls } = fakeFetch((path) => (path === 'fixtures' ? { body: { data: [] } } : { status: 429 }));
    const sm = provider(impl);
    await sportmonksTick(sm, T0);
    await sportmonksTick(sm, T0 + 60_000);
    expect(calls.filter((c) => c.pathname.endsWith('/livescores'))).toHaveLength(1);
    expect(Number(await getRedis().get('poll:sm:next'))).toBe(T0 + 300_000);
  });
});

describe('switching live feeds', () => {
  it('hides unfinished matches of the feed the server no longer polls, keeps finished ones', async () => {
    const at = (iso: string) => new Date(iso);
    const base = { source: 'live', lastSyncedAt: new Date(), format: 'T20', scheduledOvers: 20, venue: null, startTimeConfirmed: true, statusText: '', toss: null, innings: [], result: null, capabilities: { ballByBall: true, scorecard: true, toss: true, squads: true, playerStats: true } };
    const teams = [
      { key: 'india', name: 'India', shortName: 'IND', logoUrl: null },
      { key: 'australia', name: 'Australia', shortName: 'AUS', logoUrl: null },
    ];
    const [sm, oldUpcoming, oldDone] = await Match.create([
      { ...base, teams, title: 'Sportmonks fixture', providerRef: { provider: 'live', id: 'sm:1' }, status: 'UPCOMING', startTime: at('2027-01-01T10:00:00Z') },
      { ...base, teams, title: 'Old CricAPI fixture', providerRef: { provider: 'live', id: 'a1b2-uuid' }, status: 'UPCOMING', startTime: at('2027-01-02T10:00:00Z') },
      { ...base, teams, title: 'Old CricAPI result', providerRef: { provider: 'live', id: 'c3d4-uuid' }, status: 'COMPLETED', startTime: at('2026-11-02T10:00:00Z'), endedAt: at('2026-11-02T14:00:00Z') },
    ]);
    await updateSettings({ providerMode: 'live' }, 'test');
    const ids = async (bucket: string) => ((await request(app()).get(`/api/matches?bucket=${bucket}`).expect(200)).body as { data: Array<{ id: string }> }).data.map((m) => m.id);

    // No live feed configured (the test default): everything shows.
    expect(await ids('upcoming')).toEqual(expect.arrayContaining([sm!.id, oldUpcoming!.id]));

    const saved = env.SPORTMONKS_API_TOKEN;
    env.SPORTMONKS_API_TOKEN = 'configured-for-this-test';
    try {
      expect(await ids('upcoming')).toEqual([sm!.id]);
      expect(await ids('recent')).toContain(oldDone!.id);
    } finally {
      env.SPORTMONKS_API_TOKEN = saved;
    }
  });
});
