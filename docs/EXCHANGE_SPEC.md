# Exchange-style cricket: feature spec

What the rebuild adds, from a study of a typical Indian exchange-style cricket site (logged-out list, one match page, bet slip, account menu, rules). This file describes features in our own words. No names, logos, text or artwork from that site are used, and Gamb keeps its own brand and colours.

Hard limits stay: play tokens only, no deposit, withdrawal, bank, crypto, bonus or affiliate features, cricket only.

## 1. Layout (desktop)

| Area | Contents |
|---|---|
| Header | Logo, event search (3+ letters), live clock, available balance, exposure, account menu |
| Top bar | Home, In-Play, Upcoming, My Bets (cricket only) |
| Left column | Competitions list, each opening its matches |
| Centre | Match list, or the match page |
| Right column | Bet Slip and Open Bets tabs, always visible |

Phone: the same pages stacked, with the bet slip as a bottom sheet.

## 2. Match list

Two sections, In Play and Upcoming. Each row shows:
- For in-play matches, the batting side's short name, score and overs. For other matches, the start time ("Today 16:30", "Tomorrow 20:00", or a date).
- Both team names.
- Columns 1, X and 2. Each has a back price (blue) and a lay price (pink), with the amount available under each price. "–" when a price is missing, and X shows "–" unless a draw is possible.

## 3. Match page

### Score panel
- Batting team, score, overs, and "X need N runs to win" when chasing.
- A large event label for the last ball: "Ball start", "Four", "Six", "Wicket", "Maiden Over" and so on.
- CRR, plus RRR when chasing.
- Current over and previous over as ball circles, each with its total.
- Partnership runs and balls, and the last wicket.
- Batters table (R, B, 4s, 6s, SR) and the current bowler (O, M, R, W, Eco).

### Markets, in this order
1. **Bookmaker.** One back and one lay rate per runner, with a max bet. Rates are quoted like "15 / 18" (odds of 1.15 and 1.18).
2. **Match Odds.** Three back prices and three lay prices per runner, best price nearest the centre, each with an amount. Max bet shown in the header, and a Cashout button there once the user holds a back bet on it (opens a live exit offer per bet).
3. **Fancy** (sessions), with tabs. Each row shows:
   - The question, such as "34 Over Runs IND", "KL Rahul Runs", "Fall of 2nd Wkt Runs", "2nd Wkt Pship Boundaries" or "Player Boundaries".
   - The bet delay, such as 3s, and a book icon that opens a run-by-run profit and loss table.
   - No (pink), as a run with its rate underneath, such as 165 / 100.
   - Yes (blue), one run above No, such as 166 / 100.
   - Min and max bet.
   - Both runs move with every ball (see Sessions in `MARKET_RULES.md`).
4. **Premium.** Extra markets in category tabs (Match, Innings, Over, Player, Other, My Bets). We fill these from our existing player and special markets.

**Suspended state:** while a ball is in play, the whole row is covered by a "SUSPENDED" overlay and its prices can't be clicked.

## 4. Bet slip
- Clicking a price opens the slip in the right column, or a sheet on phones.
- Odds stepper (− value +). Fancy shows the run line and rate instead.
- Stake box showing the max bet.
- Quick-stake buttons that add to the stake. Users choose these values in Stake Settings.
- Cancel and Place Bet. Place Bet shows the profit for a back or Yes bet, and the liability for a lay or No bet.
- The slip expires after a countdown (about 7s), so a stale price can't be placed.
- In-play bets wait out the market's bet delay before they are accepted (existing behaviour).

## 5. Account
- Balance, and exposure: the total liability locked in open bets.
- Open Bets, Bet History, Betting Profit & Loss (by match and market), Account Statement (ledger).
- Stake Settings: ten editable quick-stake values.
- Rules, Change Password, Logout.

## 6. Bet types and settlement

| Market | Back or Yes | Lay or No |
|---|---|---|
| Match Odds | Stake locked. Win pays stake × (odds − 1) on top of the stake | Liability stake × (odds − 1) locked. Wins the stake if the runner loses |
| Bookmaker | Same as Match Odds, at the quoted rate | Same as Match Odds |
| Fancy (Haar-Jeet) | Yes at run L, rate r: wins stake × r/100 if the result is L or more | No at run L, rate r (what you risk to win 100): wins stake × 100/r if the result is below L. At rate 100 both win the stake. |

- Fancy losses are the stake. With No 165 / Yes 166, a result of exactly 165 loses both sides. Each bet keeps the run it was struck at.
- **Book:** for each runner, the net position if that runner wins, from all of the user's back and lay bets. Shown in green or red under the runner name.
- **Exposure:** the worst case across a market's outcomes. That amount is locked, rather than the sum of the stakes.

### Void rules (from section 6 of `MARKET_RULES.md`, unchanged)
- An abandoned or no-result match voids every market that hasn't been decided.
- If a session's overs are cut by rain before it is decided, that session is void.

## 7. Deliberately left out
- Deposit, withdrawal, bank details, crypto, bonuses, lossback, refer-and-earn.
- Casino, crash games, fantasy and other sports.
- App-download popups and WhatsApp contact.
