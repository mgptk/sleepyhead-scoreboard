// League records under the league's custom rules. These replace ESPN's
// records. Standing is ranked by record, then (same record) by Splooge fest
// total points, then by the order of this list.
// Team names must match ESPN's team names; capitalization, spacing and
// curly vs straight apostrophes don't matter. Teams not listed keep ESPN's
// record and standing.
// The teams in the Sacko (weeks 15–17): the teams that missed the playoffs,
// by their ESPN names (matched like the records above). If none match, the
// bottom of the standings is used instead.
export const SACKO_TEAMS = [
  "Emeka Edge-buka",
  "Rice-Tee", // formerly Pukake Party
  "Benja'maar Netanyahu",
  "Epstienne's Island",
  "BlakeCorumsSplooge",
];

// Points added to a Sacko team's week 15+16 total (negative = penalty), by
// ESPN name. They count toward Total, Proj and Sacko %.
export const SACKO_ADJUSTMENTS = {
  "Benja'maar Netanyahu": -20,
};

export const LEAGUE_RECORDS = [
  ["Cook'n Lamb", "10-3"],
  ["Brock Blockers", "9-4"],
  ["Love and kittle my balls", "8-5"],
  ["You Likey Maleeky Chuba?", "7-6"],
  ["Pickens in your Boutte", "7-6"],
  ["Emeka Edge-buka", "6-5-2"],
  ["Rice-Tee", "5-8"],
  ["Benja'maar Netanyahu", "5-7-1"],
  ["Bijst of Burden", "6-7"],
  ["Epstienne's Island", "5-8"],
  ["BlakeCorumsSplooge", "2-11"],
];
