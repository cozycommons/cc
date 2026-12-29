//! `MDSX2` and `MDSX3` datasets: decisions with the reply search's verdict on every move it played out.
//!
//! Little-endian, no padding. A 32-byte header:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | magic `MDSX2` or `MDSX3` | `[u8; 5]` |
//! | 5 | version, 2 or 3 | `u8` |
//! | 6 | ruleset, 0 Classic, 1 No Mercy | `u8` |
//! | 7 | num_players, 2 to 4 | `u8` |
//! | 8, 12, 16, 20 | obs_dim 256 or 304, act_dim 64, belief_dim 64, flags 0 | `u32` |
//! | 24 | num_samples, 0 if the export did not finish | `u64` |
//!
//! Then `num_samples` records. Each has a 48-byte head:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | game_id | `u32` |
//! | 4 | num_actions `n` | `u16` |
//! | 6 | chosen_idx, the engine's move | `u16` |
//! | 8 | seat | `u8` |
//! | 9 | winner seat, -1 for a draw | `i8` |
//! | 10, 11 | my_sets, max_opp_sets | `u8` |
//! | 12 | turn | `u16` |
//! | 14 | `EXPLORED`, `SEARCHED`, `TIGHT_RACE` | `u16` |
//! | 16, 24 | belief, belief_mask, target `i` in bit `i` | `u64` |
//! | 32 | root_value, uncalibrated win odds after chosen_idx, `seat` first, then clockwise | `[f32; 4]` |
//!
//! and a body of `2 * obs_dim + 147 * n` bytes:
//!
//! | field | type |
//! | --- | --- |
//! | obs, `encode_obs_v2` or `encode_obs_v3` | `[f16; obs_dim]` |
//! | actions, `features::encode_action` | `[[f16; 64]; n]` |
//! | codes, `features_v2::encode_action_codes` | `[[u8; 5]; n]` |
//! | search: mean_q `f32`, se_q `f32`, worlds `u16`, twin_id `u16` | `[12 bytes; n]` |
//! | prior, the network's policy | `[f16; n]` |
//!
//! `mean_q` is the seat's win chance after the network and planner's first choice, plus this move's gain over that
//! choice. `se_q` is the standard error of the gain, so it is 0 for the first choice itself. The gain only compares
//! the `worlds` both moves were played in, for the same number of rounds. Rank moves by `mean_q` within a decision,
//! but read win chances from `root_value`: the sum can leave `0..1`. All three are 0 for moves not searched.
//! `twin_id` is the first row that plays the same as this one.

use super::head_to_head::contender;
use super::*;
use crate::apex_tune::mix_seed;
use crate::features_v2::{encode_action_codes, encode_obs_v2};
use crate::suphx::{capped_keeping, encode_belief_targets, set_counts, write_games, EXPLORED};
use std::{fs, io::Write, time::Instant};

const MAGIC: &[u8; 5] = b"MDSX2";
const VERSION: u8 = 2;
const MAGIC_V3: &[u8; 5] = b"MDSX3";
const VERSION_V3: u8 = 3;
const WINNER_AT: usize = 9;
/// Record flag: at least two moves were played out against each other.
pub const SEARCHED: u16 = 1 << 1;
/// Record flag: the seat and an opponent are both one set from winning.
pub const TIGHT_RACE: u16 = 1 << 2;

struct Export {
    /// The shard format is independent of the network playing the game.
    v3: bool,
    seed: u64,
    first_game: usize,
    /// Enables opening sampling and sets the chance of trying a close second on a reaction.
    eps: f64,
    max_actions: usize,
}

fn bits(targets: &[f32]) -> u64 {
    targets.iter().enumerate().fold(0, |word, (i, &x)| word | ((x > 0.5) as u64) << i)
}

fn put_half(bytes: &mut Vec<u8>, values: &[f32]) {
    bytes.extend(values.iter().flat_map(|&x| f32_to_f16(x).to_le_bytes()));
}

fn valid_shortlist(study: &Study) -> bool {
    (1..=HALVING_CANDIDATES).contains(&study.picks.len())
        && study.picks.len() == study.gains.len()
        && study.gains.iter().all(|(gain, error)| gain.is_finite() && error.is_finite())
}

/// Each gain differs from mean_q by the same constant, which cancels in the softmax.
/// An invalid search leaves the engine's pick in place without spending a random draw.
fn sample_opening(study: &Study, rng: &mut Rng) -> Option<usize> {
    const TEMPERATURE: f64 = 0.03;
    if !valid_shortlist(study) {
        return None;
    }
    let max = study.gains.iter().map(|g| g.0).fold(f64::NEG_INFINITY, f64::max);
    let mut weights = [0.0; HALVING_CANDIDATES];
    for (w, &(gain, _)) in weights.iter_mut().zip(&study.gains) {
        *w = ((gain - max) / TEMPERATURE).exp();
    }
    let mut draw = rng.next_f64() * weights.iter().sum::<f64>();
    for (&i, w) in study.picks.iter().zip(weights) {
        draw -= w;
        if draw < 0.0 {
            return Some(i);
        }
    }
    None
}

fn play(state: &GameState, legal: &[Action], rating: &Rating, eps: f64, rng: &mut Rng) -> usize {
    let best = rating.best;
    if eps == 0.0 || rating.lethal.is_some() {
        return best;
    }
    // Settling a Debt Chip is a mandatory choice at the start of MainTurn.
    let reaction = matches!(state.decision, PendingDecision::RespondJsn { .. } | PendingDecision::PayDebt { .. })
        || matches!(legal.first(), Some(Action::SettleDebt { .. }));
    if reaction {
        if rng.next_f64() >= eps {
            return best;
        }
    } else if !matches!(state.decision, PendingDecision::MainTurn) || !(1..=8).contains(&state.turn_number) {
        return best;
    }
    if matches!(state.decision, PendingDecision::MainTurn) && state.winning_flip().is_some() {
        return best;
    }

    let (second, gap) = if let Some(study) = &rating.study {
        if !reaction {
            return sample_opening(study, rng).unwrap_or(best);
        }
        if !valid_shortlist(study) {
            return best;
        }
        let scores = || study.picks.iter().copied().zip(study.gains.iter().map(|g| g.0));
        let Some((_, first)) = scores().find(|&(i, _)| i == best) else { return best };
        let Some((i, q)) = scores().filter(|&(i, _)| i != best).max_by(|a, b| a.1.total_cmp(&b.1)) else { return best };
        (i, (first - q).abs())
    } else {
        let others = (0..legal.len()).filter(|&i| rating.twin[i] == i && i != best && !state.retraces(legal[i]));
        let Some(i) = others.max_by(|&a, &b| rating.move_wp[a].total_cmp(&rating.move_wp[b])) else { return best };
        (i, rating.win_prob - rating.move_wp[i])
    };
    let take_second = if reaction { gap <= 0.06 } else { rng.gen_range(2) == 1 };
    if take_second { second } else { best }
}

impl Export {
    /// Keep the engine's choice and root value as the targets even when the game takes another line.
    fn record(&self, bot: &DealFishBot, state: &GameState, legal: &[Action], rating: &Rating, bytes: &mut Vec<u8>) {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let seat = state.decision_player();
        let pick = rating.best;
        let alone;
        let study = match rating.study.as_ref().filter(|s| valid_shortlist(s)) {
            Some(study) => study,
            None => {
                alone = bot.study_alone(state, legal, pick);
                &alone
            }
        };
        let searched = study.picks.len() > 1;
        let mut seen = vec![None; legal.len()];
        let lead = study.odds(0)[0];
        for (k, &i) in study.picks.iter().enumerate() {
            seen[i] = Some((lead + study.gains[k].0, study.gains[k].1, study.shared[k]));
        }
        let mut root = [0.0f32; 4];
        let odds = match study.picks.iter().position(|&i| i == pick) {
            Some(k) => study.odds(k),
            None => bot.study_alone(state, legal, pick).odds(0),
        };
        let total = odds.iter().sum::<f64>().max(1.0) * (1.0 + 1e-6);
        root.iter_mut().zip(odds).for_each(|(x, p)| *x = (p / total) as f32);

        let must: Vec<usize> = (0..legal.len()).filter(|&i| i == pick || seen[i].is_some()).collect();
        let kept = capped_keeping(legal, self.max_actions, &must);
        let row_of = |i: usize| kept.iter().position(|&j| j == i).unwrap();
        let (mine, rival) = set_counts(state, seat);
        let (mut belief, mut mask) = ([0.0; BELIEF_DIM], [0.0; BELIEF_DIM]);
        encode_belief_targets(state, seat, &mut belief, &mut mask);
        let tight = DealFishBot::tight_race(state, seat);

        bytes.extend([0; 4]);
        bytes.extend((kept.len() as u16).to_le_bytes());
        bytes.extend((row_of(pick) as u16).to_le_bytes());
        bytes.extend([seat as u8, 0, mine, rival]);
        bytes.extend((state.turn_number as u16).to_le_bytes());
        bytes.extend((searched as u16 * SEARCHED | tight as u16 * TIGHT_RACE).to_le_bytes());
        bytes.extend(bits(&belief).to_le_bytes());
        bytes.extend(bits(&mask).to_le_bytes());
        bytes.extend(root.iter().flat_map(|x| x.to_le_bytes()));

        if self.v3 {
            let mut obs = [0.0; OBS_DIM_V3];
            encode_obs_v3(state, seat, &mut obs);
            put_half(bytes, &obs);
        } else {
            let mut obs = [0.0; OBS_DIM];
            encode_obs_v2(state, seat, &mut obs);
            put_half(bytes, &obs);
        }
        let mut row = [0.0; ACT_DIM];
        for &i in &kept {
            encode_action(state, seat, legal[i], &mut row);
            put_half(bytes, &row);
        }
        kept.iter().for_each(|&i| bytes.extend(encode_action_codes(state, seat, legal[i])));
        for &i in &kept {
            let (mean, error, worlds) = seen[i].unwrap_or((0.0, 0.0, 0));
            let twin = kept.iter().position(|&j| rating.twin[j] == rating.twin[i]).unwrap();
            bytes.extend((mean as f32).to_le_bytes());
            bytes.extend((error as f32).to_le_bytes());
            bytes.extend((worlds as u16).to_le_bytes());
            bytes.extend((twin as u16).to_le_bytes());
        }
        let probs = net.evaluate(state, seat, legal).action_probs;
        let mass: f32 = kept.iter().map(|&i| probs[i]).sum();
        put_half(bytes, &kept.iter().map(|&i| probs[i] / mass.max(1e-9)).collect::<Vec<_>>());
    }

    /// Plays one game and returns its records with their count.
    fn game(&self, bot: &DealFishBot, index: usize) -> (u64, Vec<u8>) {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let id = self.first_game + index;
        let eps = if id % 10 < 3 { 0.0 } else { self.eps };
        let mut explorer = Rng::from_seed(mix_seed(self.seed, 2, id as u64));
        let mut state = GameState::new(net.ruleset, net.num_players, mix_seed(self.seed, 1, id as u64));
        let mut bytes = Vec::new();
        let mut starts = Vec::new();
        loop {
            let legal = state.legal_actions();
            if legal.len() < 2 {
                let Some(&forced) = legal.first() else { break };
                state.step(forced);
                continue;
            }
            let rating = bot.rate(&state, &legal, &[]);
            let pick = rating.best;
            let played = play(&state, &legal, &rating, eps, &mut explorer);
            let start = bytes.len();
            self.record(bot, &state, &legal, &rating, &mut bytes);
            starts.push(start);
            bytes[start..start + 4].copy_from_slice(&(id as u32).to_le_bytes());
            bytes[start + 14] |= (played != pick) as u8 * EXPLORED as u8;
            state.step(legal[played]);
        }
        let winner = state.winner.map_or(-1, |w| w as i8);
        starts.iter().for_each(|&start| bytes[start + WINNER_AT] = winner as u8);
        (starts.len() as u64, bytes)
    }

    fn write(&self, bot: &DealFishBot, games: usize, threads: usize, out: &str) -> std::io::Result<u64> {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let (magic, version, dim) = if self.v3 { (MAGIC_V3, VERSION_V3, OBS_DIM_V3) } else { (MAGIC, VERSION, OBS_DIM) };
        let mut header = magic.to_vec();
        header.extend([version, net.ruleset as u8, net.num_players as u8]);
        header.extend([dim as u32, ACT_DIM as u32, BELIEF_DIM as u32, 0].iter().flat_map(|x| x.to_le_bytes()));
        header.extend(0u64.to_le_bytes());
        let mut file = fs::File::create(out)?;
        file.write_all(&header)?;
        write_games(&mut file, games, threads, |index| self.game(bot, index))
    }
}

pub fn run_export(args: &[String]) -> Result<(), String> {
    let usage = "export-gen2 <classic|no_mercy> <2..4> <games> <threads> <out> --model m.mdsw [--v3] [--engine gen2] [--seed 20261228] [--first-game 0] [--eps 0.05] [--max-actions 128]";
    let [ruleset, players, games, threads, out, flags @ ..] = args else {
        return Err(usage.into());
    };
    fn number<T: std::str::FromStr>(text: &str) -> Result<T, String> {
        text.parse().map_err(|_| format!("not a valid number: {text}"))
    }
    let ruleset = Ruleset::from_str(ruleset).ok_or(usage)?;
    let (players, games, threads): (usize, usize, usize) = (number(players)?, number(games)?, number(threads)?);
    let mut export = Export { v3: false, seed: 20_261_228, first_game: 0, eps: 0.05, max_actions: 128 };
    let (mut model, mut engine) = (None, "gen2");
    let mut flags = flags.iter();
    while let Some(flag) = flags.next() {
        if flag == "--v3" {
            export.v3 = true;
            continue;
        }
        let value = flags.next().ok_or(usage)?;
        match flag.as_str() {
            "--model" => model = Some(value),
            "--engine" => engine = value,
            "--seed" => export.seed = number(value)?,
            "--first-game" => export.first_game = number(value)?,
            "--eps" => export.eps = number(value)?,
            "--max-actions" => export.max_actions = number(value)?,
            _ => return Err(usage.into()),
        }
    }
    let in_range = games > 0
        && export.first_game.checked_add(games).is_some_and(|end| end <= u32::MAX as usize)
        && (0.0..=1.0).contains(&export.eps)
        && (CANDIDATES + 1..=u16::MAX as usize).contains(&export.max_actions);
    let Some(path) = model.filter(|_| in_range) else {
        return Err(usage.into());
    };
    let bytes = fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let net = Arc::new(SuphxNet::from_bytes(&bytes).map_err(|e| format!("{path}: {e}"))?);
    if (net.ruleset, net.num_players) != (ruleset, players) {
        return Err(format!("{path}: model does not match {ruleset:?} {players}p"));
    }
    let bot = contender(engine, &net)?.bot;
    if bot.up.gumbel_halving && export.max_actions < HALVING_CANDIDATES {
        return Err(format!("halving requires --max-actions >= {HALVING_CANDIDATES}"));
    }
    let start = Instant::now();
    let samples = export.write(&bot, games, threads, out).map_err(|e| format!("{out}: {e}"))?;
    let elapsed = start.elapsed().as_secs_f64();
    println!(
        "{{\"games\":{games},\"samples\":{samples},\"elapsed_s\":{elapsed:.3},\"samples_per_s\":{:.1}}}",
        samples as f64 / elapsed.max(1e-9)
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suphx_net::tests::synthetic_model;

    const HEAD: usize = 48;

    fn half(bytes: &[u8]) -> f32 {
        f16_to_f32(u16::from_le_bytes([bytes[0], bytes[1]]))
    }

    fn word(bytes: &[u8]) -> usize {
        u16::from_le_bytes([bytes[0], bytes[1]]) as usize
    }

    fn float(bytes: &[u8]) -> f32 {
        f32::from_le_bytes(bytes[..4].try_into().unwrap())
    }

    #[test]
    fn a_capped_halving_export_keeps_all_six_paired_estimates() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 4, Quant::F32, 7)).unwrap();
        let bot = contender("gen3+halving+window=100", &Arc::new(net)).unwrap().bot;
        let export = Export { v3: false, seed: 5, first_game: 0, eps: 0.0, max_actions: 6 };
        for seed in 1..=40 {
            let s = GameState::new(Ruleset::Classic, 4, seed);
            let legal = s.legal_actions();
            let rating = bot.rate(&s, &legal, &[]);
            let Some(study) = rating.study.as_ref().filter(|s| s.picks.len() == 6) else { continue };
            let mut bytes = Vec::new();
            export.record(&bot, &s, &legal, &rating, &mut bytes);
            assert_eq!(word(&bytes[4..]), 6);
            assert_ne!(word(&bytes[14..]) & SEARCHED as usize, 0);
            assert!(sample_opening(study, &mut Rng::from_seed(5)).is_some());
            let search = &bytes[HEAD + 2 * OBS_DIM + (2 * ACT_DIM + CODE_DIM) * 6..];
            let mut rows: Vec<_> = (0..6).collect();
            rows.sort_by_key(|&k| study.picks[k]);
            assert_eq!(study.picks[rows[word(&bytes[6..])]], rating.best);
            for (row, k) in search.chunks_exact(12).zip(rows) {
                assert_eq!(float(row), (study.odds(0)[0] + study.gains[k].0) as f32);
                assert_eq!(float(&row[4..]), study.gains[k].1 as f32);
                assert_eq!(word(&row[8..]), study.shared[k]);
            }
            return;
        }
        panic!("expected a six-move shortlist");
    }

    /// Lines from different numbers of worlds or rounds must not be ranked by their plain means.
    #[test]
    fn search_columns_hold_paired_gains_over_the_first_choice() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 2, Quant::F32, 7)).unwrap();
        let bot = contender("gen1+gap=0+pool+pass=4+drop=0.5", &Arc::new(net)).unwrap().bot;
        let export = Export { v3: false, seed: 5, first_game: 0, eps: 0.0, max_actions: 128 };
        let (mut checked, mut uneven, mut late, mut kept) = (0, 0, 0, 0);
        for seed in 1..=6 {
            let mut state = GameState::new(Ruleset::Classic, 2, seed);
            while !state.is_terminal() {
                let legal = state.legal_actions();
                if legal.len() < 2 {
                    state.step(legal[0]);
                    continue;
                }
                let mut bytes = Vec::new();
                let rating = bot.rate(&state, &legal, &[]);
                let pick = rating.best;
                export.record(&bot, &state, &legal, &rating, &mut bytes);
                if let Some(study) = rating.study {
                    let search = &bytes[HEAD + 2 * OBS_DIM + (2 * ACT_DIM + CODE_DIM) * legal.len()..];
                    let lead = study.odds(0)[0];
                    for (k, &i) in study.picks.iter().enumerate() {
                        let row = &search[12 * i..];
                        assert!((float(row) as f64 - lead - study.gains[k].0).abs() < 1e-6);
                        assert!((float(&row[4..]) as f64 - study.gains[k].1).abs() < 1e-6);
                        assert_eq!(word(&row[8..]), study.shared[k]);
                        kept += (study.shared[k] > study.values[0].len()) as usize;
                        uneven += (study.values[k].len() != study.values[0].len()) as usize;
                        late += (study.gain(k, 0).0 - study.gains[k].0).abs().gt(&1e-9) as usize;
                    }
                    assert_eq!(study.gains[0], (0.0, 0.0));
                    checked += 1;
                }
                state.step(legal[pick]);
            }
        }
        assert!(checked > 100 && uneven > 20 && late > 0 && kept > 0, "{checked} {uneven} {late} {kept}");
    }

    #[test]
    fn invalid_searches_keep_the_engine_pick_and_export_only_its_value() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 2, Quant::F32, 7)).unwrap();
        let bot = contender("gen2", &Arc::new(net)).unwrap().bot;
        let export = Export { v3: false, seed: 5, first_game: 3, eps: 1.0, max_actions: 128 };
        let state = GameState::new(Ruleset::Classic, 2, 5);
        let legal = state.legal_actions();
        let mut rating = bot.rate(&state, &legal, &[]);
        let best = rating.best;
        let other = (best + 1) % legal.len();
        let mut rng = Rng::from_seed(4);
        let before = rng.clone();
        rating.study = None;
        let mut expected = Vec::new();
        export.record(&bot, &state, &legal, &rating, &mut expected);
        for bad in [None, Some(f64::NAN), Some(f64::INFINITY), Some(f64::NEG_INFINITY)] {
            let mut study = Study::new(Vec::new());
            if let Some(gain) = bad {
                study = Study::new(vec![other, best]);
                study.gains[0].0 = gain;
            }
            assert_eq!(sample_opening(&study, &mut rng), None);
            rating.study = Some(study);
            assert_eq!(play(&state, &legal, &rating, export.eps, &mut rng), best);
            assert_eq!(rng, before);
            let mut bytes = Vec::new();
            export.record(&bot, &state, &legal, &rating, &mut bytes);
            assert_eq!(bytes, expected);
        }
    }

    #[test]
    fn opening_samples_only_searched_moves_or_the_two_highest_rated() {
        let mut state = GameState::new(Ruleset::Classic, 2, 5);
        let legal = state.legal_actions();
        let bot = DealFishBot::new("test", None, ApexBot::new("planner", 0));
        let mut rating = bot.rate(&state, &legal, &[]);
        let mut rng = Rng::from_seed(5);
        let best = rating.best;
        let mut others = (0..legal.len()).filter(|&i| rating.twin[i] == i && i != best);
        let (second, third) = (others.next().unwrap(), others.next().unwrap());
        rating.move_wp.fill(0.001);
        rating.move_wp[best] = 0.6;
        rating.move_wp[second] = 0.59;
        rating.win_prob = 0.6;
        rating.study = None;
        for searched in [false, true] {
            if searched {
                let mut study = Study::new(vec![best, third]);
                study.gains[1].0 = -0.03;
                rating.study = Some(study);
            }
            let alternative = if searched { third } else { second };
            let mut changed = 0usize;
            for _ in 0..1000 {
                let i = play(&state, &legal, &rating, 0.05, &mut rng);
                assert!(i == best || i == alternative);
                changed += (i != best) as usize;
            }
            let expected = if searched { 269 } else { 500 };
            assert!(changed.abs_diff(expected) < 65, "{changed}");
        }
        state.turn_number = 9;
        assert_eq!(play(&state, &legal, &rating, 1.0, &mut rng), best);
        state.turn_number = 8;
        rating.lethal = Some((best, 1.0));
        assert_eq!(play(&state, &legal, &rating, 1.0, &mut rng), best);
    }

    #[test]
    fn reactions_only_try_a_close_runner_up_even_after_the_opening() {
        let bot = DealFishBot::new("test", None, ApexBot::new("planner", 0));
        let mut rng = Rng::from_seed(3);
        for id in ["jsn-let-it-go", "classic-pay-one-big-bill", "debt-poison-gift"] {
            let mut state = crate::puzzles::Puzzle::find(id).unwrap().state();
            state.turn_number = 12;
            let legal = state.legal_actions();
            let mut rating = bot.rate(&state, &legal, &[]);
            let best = rating.best;
            let second = (0..legal.len()).find(|&i| i != best && rating.twin[i] == i).unwrap();
            for gap in [0.05, 0.07] {
                rating.win_prob = 0.6;
                rating.move_wp.fill(0.0);
                rating.move_wp[best] = 0.6;
                rating.move_wp[second] = 0.6 - gap;
                let mut study = Study::new(vec![best, second]);
                study.gains[1].0 = -gap;
                for search in [None, Some(study)] {
                    rating.study = search;
                    assert_eq!(play(&state, &legal, &rating, 0.0, &mut rng), best);
                    assert_eq!(play(&state, &legal, &rating, 1.0, &mut rng), if gap < 0.06 { second } else { best }, "{id}");
                }
            }
        }
    }

    #[test]
    fn v3_flag_extends_only_the_observation_of_each_record() {
        let base = std::env::temp_dir().join(format!("md-export-v3-{}", std::process::id()));
        let model = base.with_extension("mdsw");
        fs::write(&model, synthetic_model(Ruleset::Classic, 2, Quant::Int8PerRow, 7)).unwrap();
        let run = |v3| {
            let out = base.with_extension(if v3 { "mdsx3" } else { "mdsx2" });
            let mut args = vec!["classic", "2", "1", "1", out.to_str().unwrap(), "--model", model.to_str().unwrap()];
            if v3 {
                args.push("--v3");
            }
            args.extend(["--seed", "5", "--engine", "gen1"]);
            run_export(&args.into_iter().map(String::from).collect::<Vec<_>>()).unwrap();
            let bytes = fs::read(&out).unwrap();
            fs::remove_file(out).unwrap();
            bytes
        };
        let (old, new) = (run(false), run(true));
        fs::remove_file(model).unwrap();
        assert_eq!(&old[..8], b"MDSX2\x02\x00\x02");
        assert_eq!(&new[..8], b"MDSX3\x03\x00\x02");
        assert_eq!(&old[8..12], &256u32.to_le_bytes());
        assert_eq!(&new[8..12], &304u32.to_le_bytes());
        assert_eq!(&new[12..32], &old[12..32]);
        let count = u64::from_le_bytes(new[24..32].try_into().unwrap());
        assert!(count > 0);
        let state = GameState::new(Ruleset::Classic, 2, mix_seed(5, 1, 0));
        let mut obs = [0.0; OBS_DIM_V3];
        encode_obs_v3(&state, state.decision_player(), &mut obs);
        let mut encoded = Vec::new();
        put_half(&mut encoded, &obs);
        assert_eq!(&new[32 + HEAD..32 + HEAD + 608], encoded);
        let (mut a, mut b) = (32, 32);
        for _ in 0..count {
            let n = word(&new[b + 4..]);
            assert_eq!(old[a..a + HEAD + 512], new[b..b + HEAD + 512]);
            a += HEAD + 512;
            b += HEAD + 608;
            assert_eq!(old[a..a + 147 * n], new[b..b + 147 * n]);
            a += 147 * n;
            b += 147 * n;
        }
        assert_eq!((a, b), (old.len(), new.len()));
    }

    #[test]
    fn exported_records_are_clean_for_three_game_ids_and_do_not_depend_on_threads() {
        for (ruleset, players, cap, engine) in [(Ruleset::Classic, 3, 128, "gen1"), (Ruleset::NoMercy, 2, 6, "gen1+pool+pass=4+drop=1")] {
            let net = SuphxNet::from_bytes(&synthetic_model(ruleset, players, Quant::F32, 7)).unwrap();
            let bot = contender(engine, &Arc::new(net)).unwrap().bot;
            let export = Export { v3: false, seed: 5, first_game: 39, eps: 0.2, max_actions: cap };
            let file = std::env::temp_dir().join(format!("mdsx2-{}-{players}", std::process::id()));
            let path = file.to_str().unwrap();
            let run = |threads| {
                let samples = export.write(&bot, 5, threads, path).unwrap();
                (samples, fs::read(path).unwrap())
            };
            let (samples, bytes) = run(2);
            assert_eq!(run(1), (samples, bytes.clone()));
            fs::remove_file(path).unwrap();

            assert_eq!(bytes[..8], [&b"MDSX2"[..], &[2, ruleset as u8, players as u8]].concat());
            let dims: Vec<usize> = bytes[8..24].chunks(4).map(word).collect();
            assert_eq!(dims, [OBS_DIM, ACT_DIM, BELIEF_DIM, 0]);
            assert_eq!(u64::from_le_bytes(bytes[24..32].try_into().unwrap()), samples);
            let (mut at, mut count, mut searched, mut explored) = (32, 0, 0, 0);
            while at < bytes.len() {
                let head = &bytes[at..at + HEAD];
                let (n, chosen) = (word(&head[4..]), word(&head[6..]));
                assert!((39..44).contains(&word(head)) && (2..=cap).contains(&n) && chosen < n);
                assert!((head[8] as usize) < players && (head[9] as i8) < players as i8);
                let root: Vec<f32> = head[32..].chunks(4).map(float).collect();
                let sum: f32 = root.iter().sum();
                assert!(root.iter().all(|&p| p >= 0.0) && sum <= 1.0 && sum > 0.99, "{root:?}");
                assert!(root[players..].iter().all(|&p| p == 0.0));
                let codes = &bytes[at + HEAD + 2 * OBS_DIM + 2 * ACT_DIM * n..];
                assert!(codes[..5 * n].chunks(5).all(|c| c[1] < 11 && c[2] < 11 && c[3] < 32));
                let search: Vec<&[u8]> = codes[5 * n..17 * n].chunks(12).collect();
                let tried = search.iter().filter(|row| word(&row[8..]) > 0).count();
                let flags = word(&head[14..]) as u16;
                if (40..=42).contains(&word(head)) {
                    assert_eq!(flags & EXPLORED, 0);
                }
                assert_eq!(flags & SEARCHED != 0, tried > 1);
                assert!(word(&search[chosen][8..]) > 1);
                let leads = |row: &&&[u8]| word(&row[8..]) > 0 && float(&row[4..]) == 0.0;
                assert!(search.iter().any(|row| leads(&row)));
                if tried == 1 {
                    assert!((float(search[chosen]) - root[0]).abs() < 1e-4);
                }
                for (i, row) in search.iter().enumerate() {
                    let twin = word(&row[10..]);
                    assert!(twin <= i && word(&search[twin][10..]) == twin);
                    assert!((-1.0..=2.0).contains(&float(row)) && (0.0..=1.0).contains(&float(&row[4..])));
                }
                let prior: f32 = codes[17 * n..19 * n].chunks(2).map(half).sum();
                assert!((prior - 1.0).abs() < 0.01, "{prior}");
                searched += (flags & SEARCHED != 0) as usize;
                explored += (flags & EXPLORED != 0) as usize;
                count += 1;
                at += HEAD + 2 * OBS_DIM + 147 * n;
            }
            assert_eq!((at, count), (bytes.len(), samples));
            assert!(searched > 0 && explored > 0, "{searched} searched, {explored} explored of {count}");
        }
    }
}
