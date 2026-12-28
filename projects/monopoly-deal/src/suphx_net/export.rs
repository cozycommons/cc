//! `MDSX2` datasets: decisions with the reply search's verdict on every move it played out.
//!
//! Little-endian, no padding. A 32-byte header:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | magic `MDSX2` | `[u8; 5]` |
//! | 5 | version, 2 | `u8` |
//! | 6 | ruleset, 0 Classic, 1 No Mercy | `u8` |
//! | 7 | num_players, 2 to 4 | `u8` |
//! | 8, 12, 16, 20 | obs_dim 256, act_dim 64, belief_dim 64, flags 0 | `u32` |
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
//! and a body of `512 + 147 * n` bytes:
//!
//! | field | type |
//! | --- | --- |
//! | obs, `features_v2::encode_obs_v2` | `[f16; 256]` |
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
const WINNER_AT: usize = 9;
/// Record flag: at least two moves were played out against each other.
pub const SEARCHED: u16 = 1 << 1;
/// Record flag: the seat and an opponent are both one set from winning.
pub const TIGHT_RACE: u16 = 1 << 2;

struct Export {
    seed: u64,
    first_game: usize,
    /// Chance of a random move on a main-turn decision where the engine sees no winning line.
    eps: f64,
    max_actions: usize,
}

fn bits(targets: &[f32]) -> u64 {
    targets.iter().enumerate().fold(0, |word, (i, &x)| word | ((x > 0.5) as u64) << i)
}

fn put_half(bytes: &mut Vec<u8>, values: &[f32]) {
    bytes.extend(values.iter().flat_map(|&x| f32_to_f16(x).to_le_bytes()));
}

impl Export {
    /// Appends one decision. Returns where it starts, the engine's move and whether it sees a winning line.
    fn record(&self, bot: &DealFishBot, state: &GameState, legal: &[Action], bytes: &mut Vec<u8>) -> (usize, usize, bool) {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let seat = state.decision_player();
        let rating = bot.rate(state, legal, &[]);
        let pick = rating.best;
        let searched = rating.study.as_ref().is_some_and(|s| s.picks.len() > 1);
        let study = rating.study.unwrap_or_else(|| bot.study_alone(state, legal, pick));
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

        let start = bytes.len();
        bytes.extend([0; 4]);
        bytes.extend((kept.len() as u16).to_le_bytes());
        bytes.extend((row_of(pick) as u16).to_le_bytes());
        bytes.extend([seat as u8, 0, mine, rival]);
        bytes.extend((state.turn_number as u16).to_le_bytes());
        bytes.extend((searched as u16 * SEARCHED | tight as u16 * TIGHT_RACE).to_le_bytes());
        bytes.extend(bits(&belief).to_le_bytes());
        bytes.extend(bits(&mask).to_le_bytes());
        bytes.extend(root.iter().flat_map(|x| x.to_le_bytes()));

        let mut obs = [0.0; OBS_DIM];
        encode_obs_v2(state, seat, &mut obs);
        put_half(bytes, &obs);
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
        (start, pick, rating.lethal.is_some())
    }

    /// Plays one game and returns its records with their count.
    fn game(&self, bot: &DealFishBot, index: usize) -> (u64, Vec<u8>) {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let id = self.first_game + index;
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
            let (start, pick, wins) = self.record(bot, &state, &legal, &mut bytes);
            starts.push(start);
            let explore = matches!(state.decision, PendingDecision::MainTurn)
                && explorer.next_f64() < self.eps
                && !wins
                && state.winning_flip().is_none();
            let played = if explore { explorer.gen_range(legal.len()) } else { pick };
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
        let mut header = MAGIC.to_vec();
        header.extend([VERSION, net.ruleset as u8, net.num_players as u8]);
        header.extend([OBS_DIM as u32, ACT_DIM as u32, BELIEF_DIM as u32, 0].iter().flat_map(|x| x.to_le_bytes()));
        header.extend(0u64.to_le_bytes());
        let mut file = fs::File::create(out)?;
        file.write_all(&header)?;
        write_games(&mut file, games, threads, |index| self.game(bot, index))
    }
}

pub fn run_export(args: &[String]) -> Result<(), String> {
    let usage = "export-gen2 <classic|no_mercy> <2..4> <games> <threads> <out.mdsx2> --model m.mdsw [--engine gen2] [--seed 20261228] [--first-game 0] [--eps 0.05] [--max-actions 128]";
    let [ruleset, players, games, threads, out, flags @ ..] = args else {
        return Err(usage.into());
    };
    fn number<T: std::str::FromStr>(text: &str) -> Result<T, String> {
        text.parse().map_err(|_| format!("not a valid number: {text}"))
    }
    let ruleset = Ruleset::from_str(ruleset).ok_or(usage)?;
    let (players, games, threads): (usize, usize, usize) = (number(players)?, number(games)?, number(threads)?);
    let mut export = Export { seed: 20_261_228, first_game: 0, eps: 0.05, max_actions: 128 };
    let (mut model, mut engine) = (None, "gen2");
    for pair in flags.chunks(2) {
        let [flag, value] = pair else {
            return Err(usage.into());
        };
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

    /// Lines from different numbers of worlds or rounds must not be ranked by their plain means.
    #[test]
    fn search_columns_hold_paired_gains_over_the_first_choice() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 2, Quant::F32, 7)).unwrap();
        let bot = contender("gen1+gap=0+pool+pass=4+drop=0.5", &Arc::new(net)).unwrap().bot;
        let export = Export { seed: 5, first_game: 0, eps: 0.0, max_actions: 128 };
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
                let (_, pick, _) = export.record(&bot, &state, &legal, &mut bytes);
                if let Some(study) = bot.rate(&state, &legal, &[]).study {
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
    fn exported_records_parse_and_do_not_depend_on_threads() {
        for (ruleset, players, cap, engine) in [(Ruleset::Classic, 3, 128, "gen1"), (Ruleset::NoMercy, 2, 6, "gen1+pool+pass=4+drop=1")] {
            let net = SuphxNet::from_bytes(&synthetic_model(ruleset, players, Quant::F32, 7)).unwrap();
            let bot = contender(engine, &Arc::new(net)).unwrap().bot;
            let export = Export { seed: 5, first_game: 40, eps: 0.2, max_actions: cap };
            let file = std::env::temp_dir().join(format!("mdsx2-{}-{players}", std::process::id()));
            let path = file.to_str().unwrap();
            let run = |threads| {
                let samples = export.write(&bot, 2, threads, path).unwrap();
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
                assert!((40..42).contains(&word(head)) && (2..=cap).contains(&n) && chosen < n);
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
