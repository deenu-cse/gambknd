import { z } from 'zod';

/**
 * Lenient schemas for Sportmonks Cricket API v2 payloads (captured from real responses, Dec 2026).
 * Every include is optional: a fixture without `balls` is still a valid fixture.
 * Unknown fields pass through and are dropped by the normalizer.
 */

const id = z.number().int();
const nullableId = id.nullable().optional().transform((v) => v ?? null);
const num = z
  .union([z.number(), z.string(), z.null()])
  .optional()
  .transform((v) => (typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) || 0 : 0));
const str = z.string().nullable().optional().transform((v) => v ?? null);

export const smTeamSchema = z.object({ id, name: z.string(), code: str, image_path: str, national_team: z.boolean().optional() }).passthrough();

export const smPositionSchema = z.object({ name: z.string() }).passthrough();

export const smPlayerSchema = z
  .object({
    id,
    fullname: z.string().nullable().optional(),
    firstname: str,
    lastname: str,
    image_path: str,
    dateofbirth: str,
    battingstyle: str,
    bowlingstyle: str,
    position: smPositionSchema.nullable().optional(),
    country: z.object({ name: z.string() }).passthrough().nullable().optional(),
    lineup: z
      .object({ team_id: id, captain: z.boolean().optional(), wicketkeeper: z.boolean().optional(), substitution: z.boolean().optional() })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export const smScoreSchema = z
  .object({
    id,
    name: z.string().default(''),
    runs: num,
    four: z.boolean().optional().default(false),
    six: z.boolean().optional().default(false),
    bye: num,
    leg_bye: num,
    noball: num,
    noball_runs: num,
    is_wicket: z.boolean().optional().default(false),
    ball: z.boolean().optional().default(true),
    out: z.boolean().optional().default(false),
  })
  .passthrough();

export const smBallSchema = z
  .object({
    id,
    team_id: id,
    ball: num,
    scoreboard: z.string(),
    batsman_one_on_creeze_id: nullableId,
    batsman_two_on_creeze_id: nullableId,
    batsman_id: nullableId,
    bowler_id: nullableId,
    batsmanout_id: nullableId,
    catchstump_id: nullableId,
    runout_by_id: nullableId,
    batsman: smPlayerSchema.nullable().optional(),
    bowler: smPlayerSchema.nullable().optional(),
    score: smScoreSchema,
    updated_at: str,
  })
  .passthrough();

export const smRunsSchema = z.object({ team_id: id, inning: z.number().int(), score: num, wickets: num, overs: num }).passthrough();

export const smBattingSchema = z
  .object({
    scoreboard: z.string(),
    sort: num,
    team_id: id,
    active: z.boolean().optional().default(false),
    player_id: id,
    ball: num,
    score: num,
    four_x: num,
    six_x: num,
    wicket_id: nullableId,
    score_id: nullableId,
    bowling_player_id: nullableId,
    catch_stump_player_id: nullableId,
    runout_by_id: nullableId,
    fow_score: num,
    fow_balls: num,
  })
  .passthrough();

export const smBowlingSchema = z
  .object({
    scoreboard: z.string(),
    sort: num,
    team_id: id,
    active: z.boolean().optional().default(false),
    player_id: id,
    overs: num,
    medians: num,
    runs: num,
    wickets: num,
    wide: num,
    noball: num,
  })
  .passthrough();

export const smScoreboardSchema = z
  .object({
    team_id: id,
    type: z.string(),
    scoreboard: z.string(),
    wide: num,
    noball_runs: num,
    noball_balls: num,
    bye: num,
    leg_bye: num,
    penalty: num,
    total: num,
    overs: num,
    wickets: num,
  })
  .passthrough();

export const smLeagueSchema = z.object({ id, name: z.string(), code: str, image_path: str, type: str }).passthrough();
export const smSeasonSchema = z.object({ id, league_id: id.optional(), name: z.string(), code: str }).passthrough();
export const smVenueSchema = z.object({ id, name: z.string(), city: str, capacity: z.number().nullable().optional(), floodlight: z.boolean().nullable().optional() }).passthrough();

const list = <S extends z.ZodTypeAny>(s: S) =>
  z
    .array(z.unknown())
    .nullable()
    .optional()
    .transform((rows) => {
      const out: Array<z.infer<S>> = [];
      for (const row of rows ?? []) {
        const r = s.safeParse(row);
        if (r.success) out.push(r.data as z.infer<S>);
      }
      return out;
    });

export const smFixtureSchema = z
  .object({
    id,
    league_id: nullableId,
    season_id: nullableId,
    round: str,
    localteam_id: id,
    visitorteam_id: id,
    starting_at: z.string(),
    type: z.string().default('T20'),
    live: z.boolean().nullable().optional(),
    status: z.string().default('NS'),
    note: str,
    toss_won_team_id: nullableId,
    winner_team_id: nullableId,
    draw_noresult: str,
    man_of_match_id: nullableId,
    total_overs_played: z.number().nullable().optional(),
    elected: str,
    super_over: z.boolean().nullable().optional(),
    follow_on: z.boolean().nullable().optional(),
    rpc_overs: z.union([z.number(), z.string()]).nullable().optional(),
    rpc_target: z.union([z.number(), z.string()]).nullable().optional(),
    localteam: smTeamSchema.nullable().optional(),
    visitorteam: smTeamSchema.nullable().optional(),
    league: smLeagueSchema.nullable().optional(),
    season: smSeasonSchema.nullable().optional(),
    stage: z.object({ name: z.string() }).passthrough().nullable().optional(),
    venue: smVenueSchema.nullable().optional(),
    manofmatch: smPlayerSchema.nullable().optional(),
    runs: list(smRunsSchema),
    balls: list(smBallSchema),
    batting: list(smBattingSchema),
    bowling: list(smBowlingSchema),
    scoreboards: list(smScoreboardSchema),
    lineup: list(smPlayerSchema),
  })
  .passthrough();

const careerBatting = z
  .object({
    matches: num,
    innings: num,
    runs_scored: num,
    not_outs: num,
    highest_inning_score: num,
    balls_faced: num,
    four_x: num,
    six_x: num,
    hundreds: num,
    fifties: num,
  })
  .passthrough();

const careerBowling = z
  .object({
    matches: num,
    innings: num,
    overs: num,
    medians: num,
    runs: num,
    wickets: num,
    five_wickets: num,
    ten_wickets: num,
  })
  .passthrough();

export const smCareerSchema = z
  .object({ type: z.string().nullable().optional(), batting: careerBatting.nullable().optional(), bowling: careerBowling.nullable().optional() })
  .passthrough();

export const smPlayerDetailSchema = smPlayerSchema.extend({ career: list(smCareerSchema) });

export type SmTeam = z.infer<typeof smTeamSchema>;
export type SmPlayer = z.infer<typeof smPlayerSchema>;
export type SmBall = z.infer<typeof smBallSchema>;
export type SmScore = z.infer<typeof smScoreSchema>;
export type SmFixture = z.infer<typeof smFixtureSchema>;
export type SmBatting = z.infer<typeof smBattingSchema>;
export type SmBowling = z.infer<typeof smBowlingSchema>;
export type SmLeague = z.infer<typeof smLeagueSchema>;
export type SmSeason = z.infer<typeof smSeasonSchema>;
export type SmPlayerDetail = z.infer<typeof smPlayerDetailSchema>;
export type SmCareer = z.infer<typeof smCareerSchema>;
