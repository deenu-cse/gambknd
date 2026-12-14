# Market Rules

Plain-language rules for every market the engine creates. Settlement (Phase 6) implements exactly these. Tokens are play tokens with no cash value.

## General
- **Odds** are decimal, stored ×100 (`185` = 1.85), always on the standard ladder and clamped to 1.01–100.
- **Line markets are sessions** (innings total, overs 1–N, next over, fall of wicket, player runs). Their runs move with every ball and each bet keeps the run it was struck at. See *Sessions* below.
- **Margin** is applied proportionally to priced markets: implied probabilities sum to 1 + margin. Defaults are per type in Settings (match winner 5%, toss 5%, opening partnership 8%, dismissal method 10%, top batsman/bowler 15%). Admins can override them per market. Sessions carry no price margin: both sides are at even money, and the house edge is the one-run gap between No and Yes.
- **Liability shading**: when the house's worst-case loss on one selection passes 50% of the market's max liability, that selection is shortened (by up to 15% of its probability) and the others lengthen. On a session the runs move instead: up to 3 runs against the side the house is exposed to.
- **States**: `PENDING → OPEN ⇄ SUSPENDED → CLOSED → SETTLED`, or `VOID` from any unsettled state.
- **Automatic suspension** of in-play markets happens:
  - on **every delivery**, with reason `BALL`, `WICKET` or `BOUNDARY`. The market reopens after the reopen delay (default 3 s; ×1.5 after a wicket). A newer delivery restarts the wait.
  - on DRS/review (`REVIEW`), rain or delay (`RAIN`), and provider data older than the stale threshold (`STALE`, default 30 s).
  - when the model can't price (`NO_PRICE`).
  - when one selection is above 97% (`ONE_SIDED`).
  - when an admin switches betting off for the match (`BETTING_DISABLED`).
  - An **admin suspension** (`ADMIN`) is sticky: only an admin can lift it.
- **Bet delay**: in-play bets wait `betDelayMs` (default 4 s) before acceptance and are re-checked against the market then (Phase 5). Pre-match bets are accepted instantly.
- **Match finished**: every remaining market closes. Abandoned / no result: see each market below.
- **Penalty runs** count in session and over runs. The data feed sometimes shows penalty runs on the scorecard without putting them on any delivery. When that happens, the system notes the span of balls in which they appeared. A session or over market counts them if they surely fell inside its overs and ignores them if they surely fell outside. If they may have fallen inside and would change the result, the market waits. If it is still unsure when the innings ends, it is voided.

## Sessions
- **Two runs, one apart.** Each session shows a No run and a Yes run, such as No 165 / Yes 166, both at rate 100 (even money). No wins if the final number is **below** its run; Yes wins at its run **or more**. A result exactly on the gap (165 here) loses both sides.
- **Moving runs.** On every evaluation the pair is re-centred on the model's median for the final number, then shaded for liability. The No run never sits at or below runs already scored.
- **Struck at the run on screen.** A bet sends the run (x.5 line) it was placed at. If the runs moved before it lands, or during the bet delay, the bet is refused with "odds changed" and the player clicks the new run.
- **Each bet settles on its own run.** When the result is known, Yes wins if the final number is above the bet's x.5 line and No wins if it is below. A player holding Yes at a low run and No at a higher run wins both when the result falls in between (a middle).
- **No early settlement.** A session stays open until its own closing point (table below), even after the score passes a run.
- **Cut short.** If rain, a reduction or abandonment stops a session early, the score at that point is a floor. Bets whose run the score had already passed settle (Yes won, No lost). Bets on runs not yet reached are void.
- **Run position.** The book icon on a session shows, for each range of final numbers, what the player's open bets on it make or lose.
- **Manual settlement.** Admins settle a session by entering the final number. Choosing a winning side isn't enough, because bets sit at different runs.

## Main
| Market | Selections | Open | Closes | Settles | Void when |
|---|---|---|---|---|---|
| Match Winner | both teams (+ Draw in Tests) | pre-match and in-play | match end | on the official result. A tie decided by Super Over goes to the Super Over winner. | Abandoned, no result, or a tie with no Super Over (stakes refunded) |
| Toss Winner | both teams | pre-match | when the toss is known | toss winner | the toss doesn't happen |

## Innings
| Market | Line | Opens | Closes | Settles on | Void when |
|---|---|---|---|---|---|
| Innings Total Runs | projected total, re-centred every ball | innings 1 pre-match; innings 2 once innings 1 ends | innings end | final innings total. A completed chase counts its actual total. | cut short by rain or abandonment: settled as a floor (see *Sessions*) |
| Overs 1–N Runs (sessions: T20 6/10/15/20, T10 3/6, ODI every 5 overs from 10 to 50) | expected runs to the end of over N, re-centred every ball | with the innings | when over N (the session's last) starts | runs at the end of over N. If the innings is completed earlier (all out or chase won), its final total counts. | cut short by rain or abandonment: settled as a floor |
| Only Over K Runs (next over) | expected runs in that over, re-centred every ball | from the start of the over before it (or between overs) | first delivery of over K | all runs in the over, including extras and penalty runs | the over is not completed and the innings did not end (rain) |

## Wickets
| Market | Opens | Closes | Settles on | Void when |
|---|---|---|---|---|
| Fall of Nth Wicket (runs, a session) | after wicket N−1 (wicket 1 from the first ball) | when wicket N falls | team total when wicket N falls. If it never falls, the innings' final total. | the innings is reduced or abandoned before wicket N: settled as a floor |
| Method of Nth Dismissal: Caught / Bowled / LBW / Run Out / Other (stumped, hit wicket, retired out, obstructing…) | with Fall of Nth Wicket | when wicket N falls | how wicket N fell | wicket N never falls |

## Players
| Market | Opens | Closes | Settles on | Void when |
|---|---|---|---|---|
| Top Batsman (per team) | pre-match, from the squad | first ball | most runs for that team. Ties are a dead heat: stake ÷ number tied, at full odds. | the player takes no part in the match (not in any batting/bowling line) |
| Top Bowler (per team) | pre-match | first ball | most wickets. Ties are broken by fewest runs conceded, then a dead heat. | as above, or no wickets fall |
| Player Runs (a session; top three in each order) | when the batter is at the crease | dismissal or innings end | the batter's final runs in that innings. Retired not out counts as their score. | the innings is abandoned: settled as a floor |

## Specials
| Market | Opens | Closes | Settles on | Void when |
|---|---|---|---|---|
| Highest Opening Partnership | pre-match | when decided | higher first-wicket stand (or innings total if no wicket falls). Equal stands are a dead heat. | either innings isn't completed |

## Custom markets
Admins can create markets with hand-set odds. The engine suspends and closes them like any other but never reprices them. They settle manually, with a reason that goes into the audit log.

## Resettlement
If an official result is corrected, an admin can resettle a market. Every affected bet's previous settlement is reversed with ledger entries, then settled again. A user's balance can go temporarily negative if a reversed payout was already spent. The full trail is kept in the audit log.
