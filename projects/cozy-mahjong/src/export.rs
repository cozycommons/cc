//! Writes training decisions. `python/data.py` reads the same layout.

use crate::bots::{self, Style, QUICK};
use crate::features::{observe, GLOBALS, PLANES};
use crate::net::CANDIDATES;
use crate::plan::{brain, legal_distance, Outlook};
use crate::rng::Rng;
use crate::rollout::{self, Estimate};
use crate::score::Rules;
use crate::shape::Shape;
use crate::state::*;
use crate::tiles::KINDS;
use std::io::{BufWriter, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// Room for the candidates of one decision.
pub const MOST_LEGAL: usize = 24;
/// Bytes per decision.
pub const ROW: usize = PLANES * KINDS + GLOBALS + MOST_LEGAL * 13 + 20;

pub struct Job {
    pub first_seed: u64,
    pub deals: u64,
    /// Playout worlds per action.
    pub worlds: usize,
    /// Share of decisions that get playout labels.
    pub share: f32,
    /// Play out from imagined hidden hands, as the coach does, instead of the real ones.
    pub imagine: bool,
    pub threads: usize,
}

/// Random but sensible rules, weighted toward the presets.
fn random_rules(rng: &mut Rng) -> Rules {
    let casual = rng.gen_range(2) == 1;
    let mut r = if casual { Rules::CASUAL } else { Rules::CLASSIC };
    r.flowers = rng.gen_range(4) != 0;
    if rng.gen_range(3) == 0 {
        r.min_faan = [0, 1, 3][rng.gen_range(3)];
        r.max_faan = [8, 10, 13][rng.gen_range(3)];
        r.seven_pairs = rng.gen_range(2) == 0;
        r.multi_win = rng.gen_range(2) == 0;
    }
    r
}

/// Opponents of every strength, since people do not play like the best bot.
fn random_style(rng: &mut Rng) -> Style {
    let base = match rng.gen_range(10) {
        0 => bots::style(1),
        1 | 2 => bots::style(2),
        3..=5 => bots::style(3),
        _ => QUICK,
    };
    Style { slips: [0.0, 0.0, 0.04, 0.12][rng.gen_range(4)], ..base }
}

struct Row {
    seat: usize,
    chips: i32,
    bytes: Vec<u8>,
}

fn play(seed: u64, job: &Job, out: &mut Vec<u8>) -> u64 {
    let mut rng = Rng::from_seed(seed ^ 0x0DD5_EED5);
    let rules = random_rules(&mut rng);
    let (dealer, wind) = (rng.gen_range(4) as u8, rng.gen_range(4) as u8);
    let styles: [Style; 4] = std::array::from_fn(|_| random_style(&mut rng));
    let mut h = Hand::deal(rules, dealer, wind, &mut Rng::from_seed(seed), &mut ());
    let mut rows: Vec<Row> = Vec::new();
    // Imagined hands are slightly unlike real ones. The real hands are one fair draw from what the seat cannot know,
    // so their average over many deals is right.
    let dealer = if job.imagine { rollout::imagine } else { rollout::reveal };
    while !h.is_over() {
        let seat = h.to_move();
        let legal = h.legal();
        let action = bots::choose(&h, &styles[seat], &mut rng);
        let candidates = bots::shortlist(&h, &legal, CANDIDATES);
        if bots::obvious(&legal).is_none() && candidates.len() > 1 && candidates.len() <= MOST_LEGAL {
            let o = observe(&h);
            let mut bytes = Vec::with_capacity(ROW);
            o.planes.iter().for_each(|p| bytes.extend_from_slice(p));
            bytes.extend_from_slice(&o.globals);
            (0..MOST_LEGAL).for_each(|i| bytes.push(candidates.get(i).copied().unwrap_or(255)));
            // Chips above the planner's favorite: measured, its standard error, and what the planner expects.
            let labeled = rng.next_f32() < job.share;
            let found = if labeled { rollout::compare(&h, &candidates, job.worlds, dealer, &mut rng) } else { Vec::new() };
            for field in [|e: &Estimate, _: &Hand| e.mean_gain(), |e: &Estimate, h: &Hand| e.gain_error(h), |e: &Estimate, _: &Hand| e.planned] {
                for i in 0..MOST_LEGAL {
                    let e = candidates.get(i).and_then(|a| found.iter().find(|e| e.action == *a));
                    bytes.extend_from_slice(&(e.map_or(f32::NAN, |e| field(e, &h) as f32)).to_le_bytes());
                }
            }
            bytes.extend_from_slice(&seed.to_le_bytes());
            bytes.push(action);
            bytes.push(h.wall_left());
            // Which opponents really are one tile from a legal win. A label, never an input.
            let ready = (1..4).fold(0u8, |m, i| {
                let s = (seat + i) % 4;
                let o = Outlook::with(&h, s, h.melds(s), h.unseen(s), brain(&rules));
                let waits = h.hand_len(s) % 3 == 1 && legal_distance(&o, &h.hands[s], &Shape::new(&h.hands[s])) == 1;
                m | u8::from(waits) << (i - 1)
            });
            bytes.push(ready);
            bytes.push(u8::from(rules.casual));
            rows.push(Row { seat, chips: h.chips[seat], bytes });
        }
        h.apply(action, &mut ());
    }
    let n = rows.len() as u64;
    for mut r in rows {
        let won = h.wins().any(|w| w.seat as usize == r.seat);
        let dealt_in = h.wins().any(|w| w.from as usize == r.seat);
        r.bytes.extend_from_slice(&((h.chips[r.seat] - r.chips) as f32).to_le_bytes());
        r.bytes.push(u8::from(won));
        r.bytes.push(u8::from(dealt_in));
        r.bytes.extend_from_slice(&[0, 0]);
        debug_assert_eq!(r.bytes.len(), ROW);
        out.extend_from_slice(&r.bytes);
    }
    n
}

pub fn run(job: &Job, path: &str) -> std::io::Result<u64> {
    let file = Mutex::new(BufWriter::new(std::fs::File::create(path)?));
    let (next, rows) = (AtomicU64::new(0), AtomicU64::new(0));
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..job.threads)
            .map(|_| {
                scope.spawn(|| -> std::io::Result<()> {
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= job.deals {
                            return Ok(());
                        }
                        let mut out = Vec::new();
                        rows.fetch_add(play(job.first_seed + i, job, &mut out), Ordering::Relaxed);
                        file.lock().unwrap().write_all(&out)?;
                    }
                })
            })
            .collect();
        workers.into_iter().try_for_each(|w| w.join().unwrap())
    })?;
    file.into_inner().unwrap().flush()?;
    Ok(rows.into_inner())
}
