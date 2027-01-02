//! The network for the top tier. Weights are stored as int8 with a scale per row and expanded when loaded.
//! `python/model.py` defines the same network and `python/export_weights.py` writes the file.

use crate::bots;
use crate::features::*;
use crate::rollout::trust;
use crate::state::*;
use crate::tiles::KINDS;

const MAGIC: &[u8; 8] = b"MJNN0001";
const HIDDEN: usize = 128;
/// Nine claims and wins from `SELF_DRAW` to `FLOWER_WIN`, then win, deal-in, chips and three ready odds.
const EXTRAS: usize = 9 + 6;

/// Weights by input, then output, so a layer adds scaled rows and skips inputs that are zero.
struct Layer {
    outputs: usize,
    weights: Vec<f32>,
    bias: Vec<f32>,
}

impl Layer {
    fn add(&self, offset: usize, input: &[f32], out: &mut [f32]) {
        let rows = self.weights[offset * self.outputs..].chunks_exact(self.outputs);
        for (&x, row) in input.iter().zip(rows) {
            if x != 0.0 {
                out.iter_mut().zip(row).for_each(|(o, w)| *o += x * w);
            }
        }
    }

    fn run(&self, input: &[f32]) -> Vec<f32> {
        let mut out = self.bias.clone();
        self.add(0, input, &mut out);
        out
    }
}

/// One set of weights slides along each suit, another serves the honors.
struct Tiles {
    suits: Layer,
    honors: Layer,
}

impl Tiles {
    fn run(&self, x: &[Vec<f32>]) -> Vec<Vec<f32>> {
        let inputs = x[0].len();
        (0..KINDS)
            .map(|t| {
                if t >= 27 {
                    return self.honors.run(&x[t]);
                }
                let mut out = self.suits.bias.clone();
                let r = t % 9;
                if r > 0 {
                    self.suits.add(0, &x[t - 1], &mut out);
                }
                self.suits.add(inputs, &x[t], &mut out);
                if r < 8 {
                    self.suits.add(2 * inputs, &x[t + 1], &mut out);
                }
                out
            })
            .collect()
    }
}

struct Block {
    first: Tiles,
    context: Layer,
    second: Tiles,
}

pub struct Net {
    stem: Tiles,
    table: Layer,
    blocks: Vec<Block>,
    per_suit_tile: Layer,
    per_honor: Layer,
    hidden: Layer,
    extras: Layer,
}

/// How many discards the network corrects. It never saw labels for the planner's other ideas.
pub const CANDIDATES: usize = 6;

/// Chips of a standard win, the scale of the chip outputs.
fn unit(h: &Hand) -> f32 {
    if h.rules.casual { 16.0 } else { 8.0 }
}

/// What the network thinks of a position.
#[derive(Clone, Debug)]
pub struct Opinion {
    /// By action code: how much better the action is than the planner thinks, in standard wins. Only differences
    /// between legal actions mean anything.
    pub policy: [f32; ACTIONS],
    pub win: f32,
    pub deal_in: f32,
    pub chips: f32,
    pub ready: [f32; 3],
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8], String> {
        if self.0.len() < n {
            return Err("the file is too short".into());
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(head)
    }

    fn floats(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let bytes = self.take(4 * n)?;
        let out: Vec<f32> = bytes.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
        out.iter().all(|x| x.is_finite()).then_some(out).ok_or_else(|| "a weight is not finite".into())
    }

    fn layer(&mut self, inputs: usize, outputs: usize) -> Result<Layer, String> {
        let scales = self.floats(outputs)?;
        let small = self.take(inputs * outputs)?.to_vec();
        let weights = small.iter().enumerate().map(|(i, &w)| w as i8 as f32 * scales[i % outputs]).collect();
        Ok(Layer { outputs, weights, bias: self.floats(outputs)? })
    }

    fn tiles(&mut self, inputs: usize, outputs: usize) -> Result<Tiles, String> {
        Ok(Tiles { suits: self.layer(3 * inputs, outputs)?, honors: self.layer(inputs, outputs)? })
    }
}

fn relu(x: &[Vec<f32>]) -> Vec<Vec<f32>> {
    x.iter().map(|row| row.iter().map(|v| v.max(0.0)).collect()).collect()
}

/// Mean and maximum over the tiles.
fn pool(x: &[Vec<f32>]) -> Vec<f32> {
    let n = x[0].len();
    let mut out = vec![0.0; n];
    out.resize(2 * n, f32::MIN);
    for row in x {
        for (i, &v) in row.iter().enumerate() {
            out[i] += v / KINDS as f32;
            out[n + i] = out[n + i].max(v);
        }
    }
    out
}

fn odds(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

impl Net {
    pub fn parse(bytes: &[u8]) -> Result<Net, String> {
        let mut r = Reader(bytes);
        if r.take(8)? != MAGIC {
            return Err("not a Cozy Mahjong network".into());
        }
        let sizes: Vec<usize> = r.take(16)?.chunks_exact(4).map(|b| u32::from_le_bytes(b.try_into().unwrap()) as usize).collect();
        let [planes, globals, width, depth] = sizes[..] else { unreachable!() };
        if planes != PLANES || globals != GLOBALS || !(8..=512).contains(&width) || !(1..=32).contains(&depth) {
            return Err(format!("made for other inputs: {sizes:?}"));
        }
        let net = Net {
            stem: r.tiles(PLANES, width)?,
            table: r.layer(GLOBALS, width)?,
            blocks: (0..depth)
                .map(|_| Ok(Block { first: r.tiles(width, width)?, context: r.layer(2 * width, width)?, second: r.tiles(width, width)? }))
                .collect::<Result<_, String>>()?,
            per_suit_tile: r.layer(width, 3)?,
            per_honor: r.layer(width, 3)?,
            hidden: r.layer(2 * width, HIDDEN)?,
            extras: r.layer(HIDDEN, EXTRAS)?,
        };
        r.0.is_empty().then_some(net).ok_or_else(|| "the file is too long".into())
    }

    /// Raw outputs: the policy by action code, then win, deal-in, chips and ready scores.
    fn forward(&self, o: &Observation) -> Vec<f32> {
        let input: Vec<Vec<f32>> = (0..KINDS).map(|t| o.planes.iter().map(|p| p[t] as f32 / 255.0).collect()).collect();
        let globals: Vec<f32> = o.globals.iter().map(|&g| g as f32 / 255.0).collect();
        let mut x = self.stem.run(&input);
        let table = self.table.run(&globals);
        x.iter_mut().for_each(|row| row.iter_mut().zip(&table).for_each(|(a, b)| *a += b));
        for b in &self.blocks {
            let active = relu(&x);
            let mut inner = b.first.run(&active);
            let context = b.context.run(&pool(&active));
            inner.iter_mut().for_each(|row| row.iter_mut().zip(&context).for_each(|(a, c)| *a = (*a + c).max(0.0)));
            let change = b.second.run(&inner);
            x.iter_mut().zip(&change).for_each(|(row, d)| row.iter_mut().zip(d).for_each(|(a, b)| *a += b));
        }
        let active = relu(&x);
        let mut out = vec![0.0; ACTIONS + EXTRAS - 9];
        for (t, row) in active.iter().enumerate() {
            let scores = if t < 27 { self.per_suit_tile.run(row) } else { self.per_honor.run(row) };
            (0..3).for_each(|k| out[34 * k + t] = scores[k]);
        }
        let hidden: Vec<f32> = self.hidden.run(&pool(&active)).iter().map(|v| v.max(0.0)).collect();
        out[SELF_DRAW as usize..].copy_from_slice(&self.extras.run(&hidden));
        out
    }

    pub fn evaluate(&self, h: &Hand) -> Opinion {
        let out = self.forward(&observe(h));
        let rest = &out[ACTIONS..];
        Opinion {
            policy: out[..ACTIONS].try_into().unwrap(),
            win: odds(rest[0]),
            deal_in: odds(rest[1]),
            chips: rest[2] * unit(h),
            ready: std::array::from_fn(|i| odds(rest[3 + i])),
        }
    }

    /// The network's gain for each action on top of the planner's, in chips above nothing in particular.
    fn rate(&self, h: &Hand, actions: &[Action]) -> Vec<f32> {
        let policy = self.evaluate(h).policy;
        let (unit, scale) = (unit(h), trust(h).scale as f32);
        let planned = bots::rate(h, actions, &bots::style(3));
        actions.iter().zip(planned).map(|(&a, p)| scale * p + unit * policy[a as usize]).collect()
    }

    pub fn choose(&self, h: &Hand) -> Action {
        let legal = h.legal();
        if let Some(only) = bots::obvious(&legal) {
            return only;
        }
        let actions = bots::shortlist(h, &legal, CANDIDATES);
        bots::favorite(&actions, &self.rate(h, &actions))
    }
}

/// Runs recorded inputs and returns the largest gap to the recorded outputs.
pub fn parity(model: &[u8], cases: &[u8]) -> Result<f32, String> {
    const INPUT: usize = PLANES * KINDS + GLOBALS;
    const OUTPUT: usize = ACTIONS + EXTRAS - 9;
    let net = Net::parse(model)?;
    if cases.is_empty() || cases.len() % (INPUT + 4 * OUTPUT) != 0 {
        return Err("the cases do not fit this network".into());
    }
    let mut worst = 0.0f32;
    for case in cases.chunks_exact(INPUT + 4 * OUTPUT) {
        let o = Observation {
            planes: std::array::from_fn(|p| case[p * KINDS..(p + 1) * KINDS].try_into().unwrap()),
            globals: case[PLANES * KINDS..INPUT].try_into().unwrap(),
        };
        let want = case[INPUT..].chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap()));
        worst = net.forward(&o).iter().zip(want).fold(worst, |m, (a, b)| m.max((a - b).abs()));
    }
    Ok(worst)
}
