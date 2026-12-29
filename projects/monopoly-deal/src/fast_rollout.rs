//! Compact distilled fast rollout policy (`MDFR1`) loader and zero-allocation inference.
//!
//! Matches `python/suphx/fast_rollout.py` (`pack_mdfr1` / `read_mdfr1` / `mdfr1_forward_numpy`)
//! byte-for-byte. Designed to sit directly inside `Playouts::play_round` on both native and
//! `wasm32-unknown-unknown` targets.
//!
//! # `MDFR1` binary format
//!
//! Little-endian, densely packed with no padding between tensors.
//!
//! ## Header (`32` bytes, `<8s4B10H`)
//!
//! | offset | field | type | constraint |
//! | --- | --- | --- | --- |
//! | 0..8 | magic | `[u8; 8]` | `b"MDFR1\0\0\0"` |
//! | 8 | version | `u8` | `1` |
//! | 9 | ruleset | `u8` | `0` Classic, `1` No Mercy |
//! | 10 | num_players | `u8` | `2..=4` |
//! | 11 | quant | `u8` | `0` fp32, `2` row-wise int8 |
//! | 12..14 | obs_dim | `u16` | `256` (`OBS_DIM`) |
//! | 14..16 | fast_obs_dim | `u16` | `1..=obs_dim` (default `96`) |
//! | 16..18 | act_dim | `u16` | `64` (`ACT_DIM`) |
//! | 18..20 | state_hidden | `u16` | `1..=512` (default `48`) |
//! | 20..22 | emb_dim | `u16` | `1..=512` (default `32`) |
//! | 22..24 | num_hit_counts | `u16` | `1..=256` (default `5`) |
//! | 24..26 | num_color_codes | `u16` | `1..=256` (default `11`) |
//! | 26..28 | num_card_buckets | `u16` | `1..=256` (default `32`) |
//! | 28..30 | num_flag_bits | `u16` | `1..=8` (default `8`) |
//! | 30..32 | flags | `u16` | `0` |
//!
//! Followed by `fast_obs_dim` little-endian `u16` `obs_indices` (strictly ascending, unique, all
//! `< obs_dim`), then tensors in exact order:
//! 1. `state_fc1`: weight `[state_hidden, fast_obs_dim]` + `f32` bias `[state_hidden]`
//! 2. `state_fc2`: weight `[emb_dim, state_hidden]` + `f32` bias `[emb_dim]`
//! 3. `act_fc`: weight `[emb_dim, act_dim]` + `f32` bias `[emb_dim]`
//! 4. `emb_hit_count`: weight `[num_hit_counts, emb_dim]`
//! 5. `emb_color_from`: weight `[num_color_codes, emb_dim]`
//! 6. `emb_color_to`: weight `[num_color_codes, emb_dim]`
//! 7. `emb_card_bucket`: weight `[num_card_buckets, emb_dim]`
//! 8. `flags_proj`: weight `[emb_dim, num_flag_bits]`
//! 9. `act_bias`: `f32` vector `[act_dim]` (always uncompressed `f32`)
//!
//! With `quant == 2` (`Int8`), each 2D weight matrix `[rows, cols]` is stored as `rows` little-endian
//! `f32` scales followed by `rows * cols` signed `i8` steps, dequantized as `scale[r] * step[r, c]`.

use crate::cards::Ruleset;
use crate::features::{encode_action, ACT_DIM, OBS_DIM};
use crate::features_v2::{encode_action_codes, encode_obs_v2, CODE_DIM, FLAG_BITS};
use crate::rng::Rng;
use crate::state::{Action, GameState};

pub const MAGIC: &[u8; 8] = b"MDFR1\0\0\0";
pub const VERSION: u8 = 1;
pub const HEADER_BYTES: usize = 32;
pub const FAST_OBS_DIM: usize = 96;
pub const NUM_HIT_COUNTS: usize = 5;
/// `MDFR1` covers 2P-4P tables (matching `python/suphx/v2_layout.py::MAX_PLAYERS`).
pub const MAX_ROLLOUT_PLAYERS: usize = 4;
/// Dimensions up to this threshold execute strictly on stack buffers (zero heap allocations).
pub const STACK_MAX_DIM: usize = 64;

const STACK_MAX_ACTIONS: usize = 128;
const MAX_DIM: usize = 512;
const MAX_TABLE: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum FastRolloutQuant {
    Fp32 = 0,
    Int8 = 2,
}

impl FastRolloutQuant {
    pub fn name(self) -> &'static str {
        match self {
            Self::Fp32 => "fp32",
            Self::Int8 => "int8",
        }
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    quant: FastRolloutQuant,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.bytes.len() {
            return Err("MDFR1 data is truncated".into());
        }
        let (head, rest) = self.bytes.split_at(n);
        self.bytes = rest;
        Ok(head)
    }

    fn take_f32s(&mut self, n: usize, label: &str) -> Result<Vec<f32>, String> {
        let byte_len = n
            .checked_mul(4)
            .ok_or_else(|| format!("MDFR1 {label} byte length overflow"))?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(n);
        for chunk in raw.chunks_exact(4) {
            let v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if !v.is_finite() {
                return Err(format!("MDFR1 {label} contains non-finite value"));
            }
            out.push(v);
        }
        Ok(out)
    }

    fn take_matrix(&mut self, rows: usize, cols: usize, label: &str) -> Result<Vec<f32>, String> {
        let total = rows
            .checked_mul(cols)
            .ok_or_else(|| format!("MDFR1 {label} element count overflow"))?;
        match self.quant {
            FastRolloutQuant::Fp32 => self.take_f32s(total, label),
            FastRolloutQuant::Int8 => {
                // Validate every row scale before multiplying so `0 * inf` / `NaN` scales never slip past.
                let scales = self.take_f32s(rows, label)?;
                let raw_steps = self.take(total)?;
                let mut out = Vec::with_capacity(total);
                for (row_steps, &scale) in raw_steps.chunks_exact(cols).zip(&scales) {
                    for &byte in row_steps {
                        let w = scale * (byte as i8) as f32;
                        if !w.is_finite() {
                            return Err(format!("MDFR1 {label} dequantized to non-finite value"));
                        }
                        out.push(w);
                    }
                }
                Ok(out)
            }
        }
    }
}

/// Loaded `MDFR1` distilled fast rollout policy.
#[derive(Clone)]
pub struct FastRolloutNet {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub quant: FastRolloutQuant,
    pub obs_dim: usize,
    pub fast_obs_dim: usize,
    pub act_dim: usize,
    pub state_hidden: usize,
    pub emb_dim: usize,
    pub num_hit_counts: usize,
    pub num_color_codes: usize,
    pub num_card_buckets: usize,
    pub num_flag_bits: usize,
    obs_indices: Vec<u16>,
    state_fc1_weight: Vec<f32>,
    state_fc1_bias: Vec<f32>,
    state_fc2_weight: Vec<f32>,
    state_fc2_bias: Vec<f32>,
    act_fc_weight: Vec<f32>,
    act_fc_bias: Vec<f32>,
    emb_hit_count: Vec<f32>,
    emb_color_from: Vec<f32>,
    emb_color_to: Vec<f32>,
    emb_card_bucket: Vec<f32>,
    flags_proj: Vec<f32>,
    act_bias: Vec<f32>,
    inv_sqrt_emb_dim: f32,
}

impl std::fmt::Debug for FastRolloutNet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FastRolloutNet")
            .field("ruleset", &self.ruleset)
            .field("num_players", &self.num_players)
            .field("quant", &self.quant)
            .field("fast_obs_dim", &self.fast_obs_dim)
            .field("state_hidden", &self.state_hidden)
            .field("emb_dim", &self.emb_dim)
            .finish_non_exhaustive()
    }
}

struct Prepared<'a> {
    s_scaled: &'a [f32],
    eff_act_w: [f32; ACT_DIM],
    eff_flags: [f32; FLAG_BITS],
    base_bias: f32,
}

#[inline(always)]
fn dot(a: &[f32], b: &[f32]) -> f32 {
    debug_assert_eq!(a.len(), b.len());
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let ac = a.chunks_exact(4);
    let bc = b.chunks_exact(4);
    let ar = ac.remainder();
    let br = bc.remainder();
    for (x, y) in ac.zip(bc) {
        s0 += x[0] * y[0];
        s1 += x[1] * y[1];
        s2 += x[2] * y[2];
        s3 += x[3] * y[3];
    }
    let mut sum = (s0 + s1) + (s2 + s3);
    for (&x, &y) in ar.iter().zip(br) {
        sum += x * y;
    }
    sum
}

#[inline(always)]
fn silu_scalar(x: f32) -> f32 {
    let clipped = x.clamp(-60.0, 60.0);
    x / (1.0 + (-clipped).exp())
}

fn sample_from_logits_u(logits: &[f32], temperature: f32, u_unit: f64) -> usize {
    let mut max_idx = 0usize;
    let mut max_logit = f32::NEG_INFINITY;
    for (i, &l) in logits.iter().enumerate() {
        if l > max_logit {
            max_logit = l;
            max_idx = i;
        }
    }
    if !max_logit.is_finite() {
        return max_idx;
    }
    let inv_t = 1.0 / (temperature as f64);
    let mut total = 0.0f64;
    for &l in logits {
        let w = ((l as f64 - max_logit as f64) * inv_t).exp();
        if w.is_finite() && w > 0.0 {
            total += w;
        }
    }
    if !(total.is_finite() && total > 0.0) {
        return max_idx;
    }
    let mut u = u_unit * total;
    for (i, &l) in logits.iter().enumerate() {
        let w = ((l as f64 - max_logit as f64) * inv_t).exp();
        if w.is_finite() && w > 0.0 {
            if u < w {
                return i;
            }
            u -= w;
        }
    }
    max_idx
}

fn sample_from_logits(logits: &[f32], temperature: f32, rng: &mut Rng) -> usize {
    sample_from_logits_u(logits, temperature, rng.next_f64())
}

impl FastRolloutNet {
    /// Parses and validates an `MDFR1` binary payload, dequantizing `int8` rows into `f32` for fast inference.
    pub fn from_bytes(data: &[u8]) -> Result<Self, String> {
        if data.len() < HEADER_BYTES {
            return Err(format!(
                "MDFR1 data is truncated: expected at least {HEADER_BYTES} header bytes, got {}",
                data.len()
            ));
        }
        let head = &data[..HEADER_BYTES];
        if &head[0..8] != MAGIC {
            return Err("invalid MDFR1 magic".into());
        }
        let version = head[8];
        if version != VERSION {
            return Err(format!("unsupported MDFR1 version {version} (expected {VERSION})"));
        }
        let ruleset = match head[9] {
            0 => Ruleset::Classic,
            1 => Ruleset::NoMercy,
            other => return Err(format!("unknown MDFR1 ruleset id {other}")),
        };
        let num_players = head[10] as usize;
        if !(2..=MAX_ROLLOUT_PLAYERS).contains(&num_players) {
            return Err(format!(
                "MDFR1 supports 2..={MAX_ROLLOUT_PLAYERS} players, got {num_players}"
            ));
        }
        let quant = match head[11] {
            0 => FastRolloutQuant::Fp32,
            2 => FastRolloutQuant::Int8,
            other => return Err(format!("unknown MDFR1 quant id {other}")),
        };

        let read_u16 = |off: usize| u16::from_le_bytes([head[off], head[off + 1]]) as usize;
        let obs_dim = read_u16(12);
        let fast_obs_dim = read_u16(14);
        let act_dim = read_u16(16);
        let state_hidden = read_u16(18);
        let emb_dim = read_u16(20);
        let num_hit_counts = read_u16(22);
        let num_color_codes = read_u16(24);
        let num_card_buckets = read_u16(26);
        let num_flag_bits = read_u16(28);
        let flags = read_u16(30);

        if flags != 0 {
            return Err(format!("unsupported MDFR1 header flags {flags}"));
        }
        if obs_dim != OBS_DIM {
            return Err(format!(
                "MDFR1 obs_dim {obs_dim} does not match encoder OBS_DIM {OBS_DIM}"
            ));
        }
        if fast_obs_dim == 0 || fast_obs_dim > obs_dim {
            return Err(format!(
                "MDFR1 fast_obs_dim {fast_obs_dim} must be in 1..={obs_dim}"
            ));
        }
        if act_dim != ACT_DIM {
            return Err(format!(
                "MDFR1 act_dim {act_dim} does not match encoder ACT_DIM {ACT_DIM}"
            ));
        }
        if !(1..=MAX_DIM).contains(&state_hidden) {
            return Err(format!(
                "MDFR1 state_hidden {state_hidden} must be in 1..={MAX_DIM}"
            ));
        }
        if !(1..=MAX_DIM).contains(&emb_dim) {
            return Err(format!(
                "MDFR1 emb_dim {emb_dim} must be in 1..={MAX_DIM}"
            ));
        }
        if !(1..=MAX_TABLE).contains(&num_hit_counts) {
            return Err(format!(
                "MDFR1 num_hit_counts {num_hit_counts} must be in 1..={MAX_TABLE}"
            ));
        }
        if !(1..=MAX_TABLE).contains(&num_color_codes) {
            return Err(format!(
                "MDFR1 num_color_codes {num_color_codes} must be in 1..={MAX_TABLE}"
            ));
        }
        if !(1..=MAX_TABLE).contains(&num_card_buckets) {
            return Err(format!(
                "MDFR1 num_card_buckets {num_card_buckets} must be in 1..={MAX_TABLE}"
            ));
        }
        if !(1..=FLAG_BITS).contains(&num_flag_bits) {
            return Err(format!(
                "MDFR1 num_flag_bits {num_flag_bits} must be in 1..={FLAG_BITS}"
            ));
        }

        let mut r = Reader {
            bytes: &data[HEADER_BYTES..],
            quant,
        };

        let idx_bytes = r.take(fast_obs_dim * 2)?;
        let mut obs_indices = Vec::with_capacity(fast_obs_dim);
        let mut prev: Option<u16> = None;
        for chunk in idx_bytes.chunks_exact(2) {
            let idx = u16::from_le_bytes([chunk[0], chunk[1]]);
            if (idx as usize) >= obs_dim {
                return Err(format!(
                    "MDFR1 obs_index {idx} is out of range 0..{obs_dim}"
                ));
            }
            if let Some(p) = prev {
                if idx <= p {
                    return Err(format!(
                        "MDFR1 obs_indices must be strictly ascending and unique (saw {idx} after {p})"
                    ));
                }
            }
            prev = Some(idx);
            obs_indices.push(idx);
        }

        let state_fc1_weight = r.take_matrix(state_hidden, fast_obs_dim, "state_fc1.weight")?;
        let state_fc1_bias = r.take_f32s(state_hidden, "state_fc1.bias")?;
        let state_fc2_weight = r.take_matrix(emb_dim, state_hidden, "state_fc2.weight")?;
        let state_fc2_bias = r.take_f32s(emb_dim, "state_fc2.bias")?;
        let act_fc_weight = r.take_matrix(emb_dim, act_dim, "act_fc.weight")?;
        let act_fc_bias = r.take_f32s(emb_dim, "act_fc.bias")?;
        let emb_hit_count = r.take_matrix(num_hit_counts, emb_dim, "emb_hit_count.weight")?;
        let emb_color_from = r.take_matrix(num_color_codes, emb_dim, "emb_color_from.weight")?;
        let emb_color_to = r.take_matrix(num_color_codes, emb_dim, "emb_color_to.weight")?;
        let emb_card_bucket = r.take_matrix(num_card_buckets, emb_dim, "emb_card_bucket.weight")?;
        let flags_proj = r.take_matrix(emb_dim, num_flag_bits, "flags_proj.weight")?;
        let act_bias = r.take_f32s(act_dim, "act_bias.weight")?;

        if !r.bytes.is_empty() {
            return Err(format!("MDFR1 data has {} trailing bytes", r.bytes.len()));
        }

        let inv_sqrt_emb_dim = (1.0f64 / (emb_dim as f64).sqrt()) as f32;

        Ok(Self {
            ruleset,
            num_players,
            quant,
            obs_dim,
            fast_obs_dim,
            act_dim,
            state_hidden,
            emb_dim,
            num_hit_counts,
            num_color_codes,
            num_card_buckets,
            num_flag_bits,
            obs_indices,
            state_fc1_weight,
            state_fc1_bias,
            state_fc2_weight,
            state_fc2_bias,
            act_fc_weight,
            act_fc_bias,
            emb_hit_count,
            emb_color_from,
            emb_color_to,
            emb_card_bucket,
            flags_proj,
            act_bias,
            inv_sqrt_emb_dim,
        })
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn from_file(path: impl AsRef<std::path::Path>) -> Result<Self, String> {
        let bytes = std::fs::read(path.as_ref())
            .map_err(|e| format!("failed to read MDFR1 file {}: {e}", path.as_ref().display()))?;
        Self::from_bytes(&bytes)
    }

    /// Observation indices gathered from the full `OBS_DIM`-element observation vector.
    pub fn obs_indices(&self) -> &[u16] {
        &self.obs_indices
    }

    /// Returns true if this policy was trained for `(ruleset, num_players)`.
    #[inline]
    pub fn matches_game(&self, ruleset: Ruleset, num_players: usize) -> bool {
        self.ruleset == ruleset && self.num_players == num_players
    }

    /// Returns true if this policy was trained for `state`'s ruleset and player count.
    #[inline]
    pub fn fits(&self, state: &GameState) -> bool {
        self.matches_game(state.ruleset, state.num_players)
    }

    fn prepare_state<'a>(
        &self,
        obs: &[f32],
        obs_fast: &mut [f32],
        hidden: &mut [f32],
        state_emb: &'a mut [f32],
    ) -> Prepared<'a> {
        assert!(
            obs.len() >= self.obs_dim,
            "MDFR1 observation length {} is shorter than obs_dim {}",
            obs.len(),
            self.obs_dim
        );
        let f = self.fast_obs_dim;
        let h = self.state_hidden;
        let d = self.emb_dim;
        let nf = self.num_flag_bits;

        for (dst, &idx) in obs_fast[..f].iter_mut().zip(&self.obs_indices) {
            *dst = obs[idx as usize];
        }
        let obs_fast = &obs_fast[..f];

        for r in 0..h {
            let row = &self.state_fc1_weight[r * f..(r + 1) * f];
            hidden[r] = silu_scalar(dot(row, obs_fast) + self.state_fc1_bias[r]);
        }
        let hidden = &hidden[..h];

        let scale = self.inv_sqrt_emb_dim;
        for j in 0..d {
            let row = &self.state_fc2_weight[j * h..(j + 1) * h];
            state_emb[j] = (dot(row, hidden) + self.state_fc2_bias[j]) * scale;
        }
        let s_scaled = &state_emb[..d];

        let mut eff_act_w = [0.0f32; ACT_DIM];
        eff_act_w.copy_from_slice(&self.act_bias);
        let mut eff_flags = [0.0f32; FLAG_BITS];
        for (j, &sj) in s_scaled.iter().enumerate() {
            let act_row = &self.act_fc_weight[j * ACT_DIM..(j + 1) * ACT_DIM];
            for (dst, &w) in eff_act_w.iter_mut().zip(act_row) {
                *dst += sj * w;
            }
            let flag_row = &self.flags_proj[j * nf..(j + 1) * nf];
            for (dst, &w) in eff_flags[..nf].iter_mut().zip(flag_row) {
                *dst += sj * w;
            }
        }
        let base_bias = dot(s_scaled, &self.act_fc_bias);

        Prepared {
            s_scaled,
            eff_act_w,
            eff_flags,
            base_bias,
        }
    }

    fn with_prepared<R>(&self, obs: &[f32], run: impl FnOnce(&Prepared<'_>) -> R) -> R {
        let mut obs_fast = [0.0f32; OBS_DIM];
        if self.state_hidden <= STACK_MAX_DIM && self.emb_dim <= STACK_MAX_DIM {
            let mut hidden = [0.0f32; STACK_MAX_DIM];
            let mut state_emb = [0.0f32; STACK_MAX_DIM];
            let prep = self.prepare_state(obs, &mut obs_fast, &mut hidden, &mut state_emb);
            run(&prep)
        } else {
            let mut hidden = vec![0.0f32; self.state_hidden];
            let mut state_emb = vec![0.0f32; self.emb_dim];
            let prep = self.prepare_state(obs, &mut obs_fast, &mut hidden, &mut state_emb);
            run(&prep)
        }
    }

    #[inline]
    fn score_one(&self, prep: &Prepared<'_>, act: &[f32; ACT_DIM], code: &[u8; CODE_DIM]) -> f32 {
        let d = self.emb_dim;
        let s = prep.s_scaled;
        let hc = (code[0].count_ones() as usize).min(self.num_hit_counts - 1);
        let cf = (code[1] as usize).min(self.num_color_codes - 1);
        let ct = (code[2] as usize).min(self.num_color_codes - 1);
        let cb = (code[3] as usize).min(self.num_card_buckets - 1);

        let mut logit = prep.base_bias
            + dot(&prep.eff_act_w, act)
            + dot(s, &self.emb_hit_count[hc * d..(hc + 1) * d])
            + dot(s, &self.emb_color_from[cf * d..(cf + 1) * d])
            + dot(s, &self.emb_color_to[ct * d..(ct + 1) * d])
            + dot(s, &self.emb_card_bucket[cb * d..(cb + 1) * d]);

        let flags = code[4];
        for b in 0..self.num_flag_bits {
            if (flags >> b) & 1 != 0 {
                logit += prep.eff_flags[b];
            }
        }
        logit
    }

    /// Scores `acts`/`codes` for a single observation into `out_logits`.
    ///
    /// Accepts any `obs` slice of length `>= self.obs_dim` (both 256-float v2 and 304-float v3
    /// observations work directly). Performs zero heap allocations when
    /// `state_hidden <= STACK_MAX_DIM && emb_dim <= STACK_MAX_DIM`.
    pub fn score_actions(
        &self,
        obs: &[f32],
        acts: &[[f32; ACT_DIM]],
        codes: &[[u8; CODE_DIM]],
        out_logits: &mut [f32],
    ) {
        assert_eq!(acts.len(), codes.len(), "acts and codes length mismatch");
        assert_eq!(
            acts.len(),
            out_logits.len(),
            "acts and out_logits length mismatch"
        );
        assert!(
            obs.len() >= self.obs_dim,
            "MDFR1 observation length {} is shorter than obs_dim {}",
            obs.len(),
            self.obs_dim
        );
        if acts.is_empty() {
            return;
        }
        self.with_prepared(obs, |prep| {
            for ((act, code), dst) in acts.iter().zip(codes).zip(out_logits.iter_mut()) {
                *dst = self.score_one(prep, act, code);
            }
        });
    }

    /// Returns the greedy argmax action index (deterministic first-max tie-break), or `None` if empty.
    ///
    /// Performs zero heap allocations when `state_hidden <= STACK_MAX_DIM && emb_dim <= STACK_MAX_DIM`.
    pub fn pick_action(
        &self,
        obs: &[f32],
        acts: &[[f32; ACT_DIM]],
        codes: &[[u8; CODE_DIM]],
    ) -> Option<usize> {
        assert_eq!(acts.len(), codes.len(), "acts and codes length mismatch");
        assert!(
            obs.len() >= self.obs_dim,
            "MDFR1 observation length {} is shorter than obs_dim {}",
            obs.len(),
            self.obs_dim
        );
        if acts.is_empty() {
            return None;
        }
        if acts.len() == 1 {
            return Some(0);
        }
        Some(self.with_prepared(obs, |prep| {
            let mut best_idx = 0usize;
            let mut best_logit = f32::NEG_INFINITY;
            for (i, (act, code)) in acts.iter().zip(codes).enumerate() {
                let logit = self.score_one(prep, act, code);
                if logit > best_logit {
                    best_logit = logit;
                    best_idx = i;
                }
            }
            best_idx
        }))
    }

    /// Samples a legal action index from `softmax(logits / temperature)`, falling back to greedy
    /// argmax when `temperature <= 0.0` or non-finite.
    pub fn sample_action(
        &self,
        obs: &[f32],
        acts: &[[f32; ACT_DIM]],
        codes: &[[u8; CODE_DIM]],
        temperature: f32,
        rng: &mut Rng,
    ) -> Option<usize> {
        assert_eq!(acts.len(), codes.len(), "acts and codes length mismatch");
        assert!(
            obs.len() >= self.obs_dim,
            "MDFR1 observation length {} is shorter than obs_dim {}",
            obs.len(),
            self.obs_dim
        );
        if acts.is_empty() {
            return None;
        }
        if acts.len() == 1 {
            return Some(0);
        }
        if !(temperature.is_finite() && temperature > 0.0) {
            return self.pick_action(obs, acts, codes);
        }
        if acts.len() <= STACK_MAX_ACTIONS {
            let mut logits = [0.0f32; STACK_MAX_ACTIONS];
            let buf = &mut logits[..acts.len()];
            self.score_actions(obs, acts, codes, buf);
            Some(sample_from_logits(buf, temperature, rng))
        } else {
            let mut logits = vec![0.0f32; acts.len()];
            self.score_actions(obs, acts, codes, &mut logits);
            Some(sample_from_logits(&logits, temperature, rng))
        }
    }

    /// Encodes `(state, me, legal)` with `features_v2` (`encode_obs_v2`, `encode_action`,
    /// `encode_action_codes`) and writes one logit per legal action into `out_logits`.
    pub fn score_state(
        &self,
        state: &GameState,
        me: usize,
        legal: &[Action],
        out_logits: &mut [f32],
    ) {
        assert_eq!(
            legal.len(),
            out_logits.len(),
            "legal and out_logits length mismatch"
        );
        if legal.is_empty() {
            return;
        }
        let mut obs = [0.0f32; OBS_DIM];
        encode_obs_v2(state, me, &mut obs);
        self.with_prepared(&obs, |prep| {
            let mut act = [0.0f32; ACT_DIM];
            for (&action, dst) in legal.iter().zip(out_logits.iter_mut()) {
                encode_action(state, me, action, &mut act);
                let code = encode_action_codes(state, me, action);
                *dst = self.score_one(prep, &act, &code);
            }
        });
    }

    /// One-call state policy selector for `Playouts::play_round`.
    ///
    /// Greedy when `temperature <= 0.0` (or non-finite) or `rng` is `None`; otherwise samples from
    /// `softmax(logits / temperature)`.
    pub fn pick_state_action(
        &self,
        state: &GameState,
        me: usize,
        legal: &[Action],
        temperature: f32,
        rng: Option<&mut Rng>,
    ) -> Option<Action> {
        if legal.is_empty() {
            return None;
        }
        if legal.len() == 1 {
            return Some(legal[0]);
        }
        let rng = match rng {
            Some(r) if temperature.is_finite() && temperature > 0.0 => Some(r),
            _ => None,
        };
        let Some(rng) = rng else {
            let mut obs = [0.0f32; OBS_DIM];
            encode_obs_v2(state, me, &mut obs);
            let best = self.with_prepared(&obs, |prep| {
                let mut act = [0.0f32; ACT_DIM];
                let mut best_idx = 0usize;
                let mut best_logit = f32::NEG_INFINITY;
                for (i, &action) in legal.iter().enumerate() {
                    encode_action(state, me, action, &mut act);
                    let code = encode_action_codes(state, me, action);
                    let logit = self.score_one(prep, &act, &code);
                    if logit > best_logit {
                        best_logit = logit;
                        best_idx = i;
                    }
                }
                best_idx
            });
            return Some(legal[best]);
        };
        let idx = if legal.len() <= STACK_MAX_ACTIONS {
            let mut logits = [0.0f32; STACK_MAX_ACTIONS];
            let buf = &mut logits[..legal.len()];
            self.score_state(state, me, legal, buf);
            sample_from_logits(buf, temperature, rng)
        } else {
            let mut logits = vec![0.0f32; legal.len()];
            self.score_state(state, me, legal, &mut logits);
            sample_from_logits(&logits, temperature, rng)
        };
        Some(legal[idx])
    }

    /// Zero-allocation (for `<= 128` legal actions and stack-sized weights) rollout action selector
    /// for `Playouts::play_round`.
    ///
    /// - Fast-path: returns `legal[0]` immediately when `legal.len() == 1` (zero obs encoding,
    ///   zero matmul, zero RNG consumption).
    /// - When `temp <= 0.0 || !temp.is_finite()`, selects the greedy argmax (zero RNG consumption).
    /// - Otherwise computes logits on the stack (`[0.0f32; 128]`, heap fallback only when
    ///   `legal.len() > 128`) and samples via `sample_from_logits`.
    pub fn choose_state_action(
        &self,
        state: &GameState,
        seat: usize,
        legal: &[Action],
        temp: f32,
        rng: &mut Rng,
    ) -> Action {
        assert!(
            !legal.is_empty(),
            "choose_state_action called with empty legal actions"
        );
        if legal.len() == 1 {
            return legal[0];
        }
        if !(temp.is_finite() && temp > 0.0) {
            return self
                .pick_state_action(state, seat, legal, 0.0, None)
                .expect("non-empty legal actions");
        }
        let idx = if legal.len() <= STACK_MAX_ACTIONS {
            let mut logits = [0.0f32; STACK_MAX_ACTIONS];
            let buf = &mut logits[..legal.len()];
            self.score_state(state, seat, legal, buf);
            sample_from_logits(buf, temp, rng)
        } else {
            let mut logits = vec![0.0f32; legal.len()];
            self.score_state(state, seat, legal, &mut logits);
            sample_from_logits(&logits, temp, rng)
        };
        legal[idx]
    }
}

#[cfg(test)]
impl FastRolloutNet {
    pub(crate) fn test_random(
        seed: u64,
        ruleset: Ruleset,
        num_players: usize,
        quant: FastRolloutQuant,
        state_hidden: usize,
        emb_dim: usize,
    ) -> Self {
        let spec = tests::random_spec(seed, ruleset, num_players, quant, state_hidden, emb_dim);
        Self::from_bytes(&tests::pack_test_mdfr1(&spec)).expect("valid test MDFR1")
    }

    /// Tiny deterministic network whose preference between `pos_act_slot` and `neg_act_slot` flips
    /// sign based on whether `obs[obs_index]` is `>= 0.5` (`pos_act_slot`) or `0.0` (`neg_act_slot`).
    pub(crate) fn test_obs_action_gate(
        ruleset: Ruleset,
        num_players: usize,
        obs_index: u16,
        pos_act_slot: usize,
        neg_act_slot: usize,
    ) -> Self {
        let mut act_fc_w = vec![0.0f32; ACT_DIM];
        act_fc_w[pos_act_slot] = 1.0;
        act_fc_w[neg_act_slot] = -1.0;
        let spec = tests::TestModelSpec {
            ruleset,
            num_players,
            quant: FastRolloutQuant::Fp32,
            obs_indices: vec![obs_index],
            state_hidden: 1,
            emb_dim: 1,
            num_hit_counts: 1,
            num_color_codes: 1,
            num_card_buckets: 1,
            num_flag_bits: 1,
            state_fc1_w: vec![10.0],
            state_fc1_b: vec![-5.0],
            state_fc2_w: vec![1.0],
            state_fc2_b: vec![-1.0],
            act_fc_w,
            act_fc_b: vec![0.0],
            emb_hit_count: vec![0.0],
            emb_color_from: vec![0.0],
            emb_color_to: vec![0.0],
            emb_card_bucket: vec![0.0],
            flags_proj: vec![0.0],
            act_bias: vec![0.0; ACT_DIM],
        };
        Self::from_bytes(&tests::pack_test_mdfr1(&spec)).expect("valid gate test MDFR1")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features_v2::{CARD_BUCKETS, COLOR_CODES};

    const FAST_OBS_INDICES: [u16; FAST_OBS_DIM] = [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 32, 33, 45, 46, 47, 50, 63,
        64, 65, 66, 67, 68, 69, 70, 71, 92, 93, 95, 96, 99, 100, 103, 115, 117, 119, 123, 124, 127,
        128, 131, 143, 145, 147, 151, 152, 155, 156, 159, 171, 173, 175, 206, 207, 208, 209, 210,
        211, 220, 221, 225, 226, 227, 228, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240,
        241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 252, 253, 254, 255,
    ];

    pub(super) struct TestModelSpec {
        pub(super) ruleset: Ruleset,
        pub(super) num_players: usize,
        pub(super) quant: FastRolloutQuant,
        pub(super) obs_indices: Vec<u16>,
        pub(super) state_hidden: usize,
        pub(super) emb_dim: usize,
        pub(super) num_hit_counts: usize,
        pub(super) num_color_codes: usize,
        pub(super) num_card_buckets: usize,
        pub(super) num_flag_bits: usize,
        pub(super) state_fc1_w: Vec<f32>,
        pub(super) state_fc1_b: Vec<f32>,
        pub(super) state_fc2_w: Vec<f32>,
        pub(super) state_fc2_b: Vec<f32>,
        pub(super) act_fc_w: Vec<f32>,
        pub(super) act_fc_b: Vec<f32>,
        pub(super) emb_hit_count: Vec<f32>,
        pub(super) emb_color_from: Vec<f32>,
        pub(super) emb_color_to: Vec<f32>,
        pub(super) emb_card_bucket: Vec<f32>,
        pub(super) flags_proj: Vec<f32>,
        pub(super) act_bias: Vec<f32>,
    }

    fn random_vec(rng: &mut Rng, len: usize, scale: f32) -> Vec<f32> {
        (0..len).map(|_| rng.next_normal() as f32 * scale).collect()
    }

    pub(super) fn random_spec(
        seed: u64,
        ruleset: Ruleset,
        num_players: usize,
        quant: FastRolloutQuant,
        state_hidden: usize,
        emb_dim: usize,
    ) -> TestModelSpec {
        let mut rng = Rng::from_seed(seed);
        let f = FAST_OBS_DIM;
        let h = state_hidden;
        let d = emb_dim;
        let a = ACT_DIM;
        TestModelSpec {
            ruleset,
            num_players,
            quant,
            obs_indices: FAST_OBS_INDICES.to_vec(),
            state_hidden: h,
            emb_dim: d,
            num_hit_counts: NUM_HIT_COUNTS,
            num_color_codes: COLOR_CODES,
            num_card_buckets: CARD_BUCKETS,
            num_flag_bits: FLAG_BITS,
            state_fc1_w: random_vec(&mut rng, h * f, 0.15),
            state_fc1_b: random_vec(&mut rng, h, 0.05),
            state_fc2_w: random_vec(&mut rng, d * h, 0.15),
            state_fc2_b: random_vec(&mut rng, d, 0.05),
            act_fc_w: random_vec(&mut rng, d * a, 0.15),
            act_fc_b: random_vec(&mut rng, d, 0.05),
            emb_hit_count: random_vec(&mut rng, NUM_HIT_COUNTS * d, 0.08),
            emb_color_from: random_vec(&mut rng, COLOR_CODES * d, 0.08),
            emb_color_to: random_vec(&mut rng, COLOR_CODES * d, 0.08),
            emb_card_bucket: random_vec(&mut rng, CARD_BUCKETS * d, 0.08),
            flags_proj: random_vec(&mut rng, d * FLAG_BITS, 0.08),
            act_bias: random_vec(&mut rng, a, 0.1),
        }
    }

    fn push_matrix(out: &mut Vec<u8>, data: &[f32], rows: usize, cols: usize, quant: FastRolloutQuant) {
        assert_eq!(data.len(), rows * cols);
        match quant {
            FastRolloutQuant::Fp32 => {
                for &v in data {
                    out.extend_from_slice(&v.to_le_bytes());
                }
            }
            FastRolloutQuant::Int8 => {
                let mut scales = Vec::with_capacity(rows);
                for row in data.chunks_exact(cols) {
                    let max_abs = row.iter().fold(0.0f32, |m, &v| m.max(v.abs()));
                    let scale = max_abs / 127.0;
                    scales.push(scale);
                    out.extend_from_slice(&scale.to_le_bytes());
                }
                for (row, &scale) in data.chunks_exact(cols).zip(&scales) {
                    let denom = if scale > 0.0 { scale } else { 1.0 };
                    for &v in row {
                        let q = (v / denom).round().clamp(-127.0, 127.0) as i8;
                        out.push(q as u8);
                    }
                }
            }
        }
    }

    fn push_f32s(out: &mut Vec<u8>, data: &[f32]) {
        for &v in data {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }

    pub(super) fn pack_test_mdfr1(spec: &TestModelSpec) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(MAGIC);
        out.push(VERSION);
        out.push(spec.ruleset as u8);
        out.push(spec.num_players as u8);
        out.push(spec.quant as u8);
        for field in [
            OBS_DIM as u16,
            spec.obs_indices.len() as u16,
            ACT_DIM as u16,
            spec.state_hidden as u16,
            spec.emb_dim as u16,
            spec.num_hit_counts as u16,
            spec.num_color_codes as u16,
            spec.num_card_buckets as u16,
            spec.num_flag_bits as u16,
            0u16,
        ] {
            out.extend_from_slice(&field.to_le_bytes());
        }
        assert_eq!(out.len(), HEADER_BYTES);
        for &idx in &spec.obs_indices {
            out.extend_from_slice(&idx.to_le_bytes());
        }
        let f = spec.obs_indices.len();
        let h = spec.state_hidden;
        let d = spec.emb_dim;
        push_matrix(&mut out, &spec.state_fc1_w, h, f, spec.quant);
        push_f32s(&mut out, &spec.state_fc1_b);
        push_matrix(&mut out, &spec.state_fc2_w, d, h, spec.quant);
        push_f32s(&mut out, &spec.state_fc2_b);
        push_matrix(&mut out, &spec.act_fc_w, d, ACT_DIM, spec.quant);
        push_f32s(&mut out, &spec.act_fc_b);
        push_matrix(&mut out, &spec.emb_hit_count, spec.num_hit_counts, d, spec.quant);
        push_matrix(&mut out, &spec.emb_color_from, spec.num_color_codes, d, spec.quant);
        push_matrix(&mut out, &spec.emb_color_to, spec.num_color_codes, d, spec.quant);
        push_matrix(&mut out, &spec.emb_card_bucket, spec.num_card_buckets, d, spec.quant);
        push_matrix(&mut out, &spec.flags_proj, d, spec.num_flag_bits, spec.quant);
        push_f32s(&mut out, &spec.act_bias);
        out
    }

    /// Naive unfactored reference forward matching `mdfr1_forward_numpy` step-for-step.
    fn naive_reference_logits(
        net: &FastRolloutNet,
        obs: &[f32],
        acts: &[[f32; ACT_DIM]],
        codes: &[[u8; CODE_DIM]],
    ) -> Vec<f32> {
        let f = net.fast_obs_dim;
        let h = net.state_hidden;
        let d = net.emb_dim;
        let nf = net.num_flag_bits;
        let obs_fast: Vec<f32> = net.obs_indices.iter().map(|&i| obs[i as usize]).collect();
        let mut hid = vec![0.0f32; h];
        for r in 0..h {
            let mut sum = net.state_fc1_bias[r];
            for c in 0..f {
                sum += net.state_fc1_weight[r * f + c] * obs_fast[c];
            }
            hid[r] = silu_scalar(sum);
        }
        let mut s = vec![0.0f32; d];
        for j in 0..d {
            let mut sum = net.state_fc2_bias[j];
            for r in 0..h {
                sum += net.state_fc2_weight[j * h + r] * hid[r];
            }
            s[j] = sum;
        }
        let scale = 1.0f32 / (d as f32).sqrt();
        acts.iter()
            .zip(codes)
            .map(|(act, code)| {
                let hc = (code[0].count_ones() as usize).min(net.num_hit_counts - 1);
                let cf = (code[1] as usize).min(net.num_color_codes - 1);
                let ct = (code[2] as usize).min(net.num_color_codes - 1);
                let cb = (code[3] as usize).min(net.num_card_buckets - 1);
                let mut dot_sa = 0.0f32;
                for j in 0..d {
                    let mut aj = net.act_fc_bias[j]
                        + net.emb_hit_count[hc * d + j]
                        + net.emb_color_from[cf * d + j]
                        + net.emb_color_to[ct * d + j]
                        + net.emb_card_bucket[cb * d + j];
                    for k in 0..ACT_DIM {
                        aj += net.act_fc_weight[j * ACT_DIM + k] * act[k];
                    }
                    for b in 0..nf {
                        if (code[4] >> b) & 1 != 0 {
                            aj += net.flags_proj[j * nf + b];
                        }
                    }
                    dot_sa += s[j] * aj;
                }
                let mut bias_term = 0.0f32;
                for k in 0..ACT_DIM {
                    bias_term += act[k] * net.act_bias[k];
                }
                dot_sa * scale + bias_term
            })
            .collect()
    }

    #[test]
    fn exact_wire_byte_sizes_for_tiny_and_default_configs() {
        let tiny_int8 = pack_test_mdfr1(&random_spec(1, Ruleset::NoMercy, 4, FastRolloutQuant::Int8, 8, 8));
        let tiny_fp32 = pack_test_mdfr1(&random_spec(1, Ruleset::NoMercy, 4, FastRolloutQuant::Fp32, 8, 8));
        assert_eq!(tiny_int8.len(), 2_820);
        assert_eq!(tiny_fp32.len(), 8_096);

        let default_int8 = pack_test_mdfr1(&random_spec(2, Ruleset::NoMercy, 4, FastRolloutQuant::Int8, 48, 32));
        let default_fp32 = pack_test_mdfr1(&random_spec(2, Ruleset::NoMercy, 4, FastRolloutQuant::Fp32, 48, 32));
        assert!(default_int8.len() <= 15 * 1024);
        assert!(default_fp32.len() <= 45 * 1024);
    }

    #[test]
    fn factored_forward_matches_unfactored_reference_for_stack_and_heap_dims() {
        for (h, d, quant) in [
            (8, 8, FastRolloutQuant::Fp32),
            (8, 8, FastRolloutQuant::Int8),
            (48, 32, FastRolloutQuant::Fp32),
            (48, 32, FastRolloutQuant::Int8),
            (72, 68, FastRolloutQuant::Int8), // exercises heap-fallback scratch path (> STACK_MAX_DIM)
        ] {
            let spec = random_spec(17, Ruleset::NoMercy, 4, quant, h, d);
            let blob = pack_test_mdfr1(&spec);
            let net = FastRolloutNet::from_bytes(&blob).expect("valid MDFR1");

            let mut rng = Rng::from_seed(99);
            let obs: Vec<f32> = (0..304).map(|_| rng.next_normal() as f32 * 0.5).collect();
            let acts: Vec<[f32; ACT_DIM]> = (0..16)
                .map(|_| std::array::from_fn(|_| rng.next_normal() as f32 * 0.4))
                .collect();
            let codes: Vec<[u8; CODE_DIM]> = (0..16)
                .map(|i| {
                    [
                        (i * 37) as u8,
                        (i * 3) as u8,
                        (i * 5) as u8,
                        (i * 7) as u8,
                        (i * 19) as u8,
                    ]
                })
                .collect();

            let mut got = vec![0.0f32; acts.len()];
            net.score_actions(&obs, &acts, &codes, &mut got);
            let want = naive_reference_logits(&net, &obs, &acts, &codes);
            let max_diff = got
                .iter()
                .zip(&want)
                .map(|(a, b)| (a - b).abs())
                .fold(0.0f32, f32::max);
            assert!(
                max_diff < 1e-5,
                "h={h} d={d} quant={quant:?} max_diff={max_diff}"
            );

            let best = net.pick_action(&obs, &acts, &codes).unwrap();
            let want_best = want
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.total_cmp(b))
                .unwrap()
                .0;
            assert_eq!(best, want_best);
        }
    }

    #[test]
    fn zero_scale_rows_and_clamped_codes_work_identically() {
        let mut spec = random_spec(23, Ruleset::Classic, 3, FastRolloutQuant::Int8, 8, 8);
        // Force row 0 of state_fc1, row 2 of act_fc, and row 0 of flags_proj to all zeros (scale == 0.0).
        spec.state_fc1_w[..FAST_OBS_DIM].fill(0.0);
        spec.act_fc_w[2 * ACT_DIM..3 * ACT_DIM].fill(0.0);
        spec.flags_proj[..FLAG_BITS].fill(0.0);

        let blob = pack_test_mdfr1(&spec);
        let net = FastRolloutNet::from_bytes(&blob).expect("zero-scale rows must load cleanly");
        assert!(net.state_fc1_weight[..FAST_OBS_DIM].iter().all(|&w| w == 0.0));
        assert!(net.act_fc_weight[2 * ACT_DIM..3 * ACT_DIM].iter().all(|&w| w == 0.0));
        assert!(net.flags_proj[..FLAG_BITS].iter().all(|&w| w == 0.0));

        let obs = [0.25f32; OBS_DIM];
        let acts = [[0.1f32; ACT_DIM]; 4];
        // Pair (0, 1): hit_mask with 4 bits vs 8 bits both clamp to num_hit_counts - 1 = 4;
        // out-of-range color/card codes clamp to table max.
        let codes = [
            [0b0000_1111, 250, 199, 255, 0xA5],
            [0b1111_1111, (COLOR_CODES - 1) as u8, (COLOR_CODES - 1) as u8, (CARD_BUCKETS - 1) as u8, 0xA5],
            [0b0000_0001, 0, 0, 0, 0x00],
            [0b1000_0000, 0, 0, 0, 0x00],
        ];
        let mut logits = [0.0f32; 4];
        net.score_actions(&obs, &acts, &codes, &mut logits);
        assert!(logits.iter().all(|v| v.is_finite()));
        assert!((logits[0] - logits[1]).abs() < 1e-6);
        assert!((logits[2] - logits[3]).abs() < 1e-6);
    }

    #[test]
    fn unused_observation_slots_do_not_affect_logits() {
        let spec = random_spec(31, Ruleset::NoMercy, 4, FastRolloutQuant::Fp32, 16, 12);
        let net = FastRolloutNet::from_bytes(&pack_test_mdfr1(&spec)).unwrap();
        let mut obs_a = [0.2f32; OBS_DIM];
        let mut obs_b = obs_a;
        let mut used = [false; OBS_DIM];
        for &i in net.obs_indices() {
            used[i as usize] = true;
        }
        for (i, &is_used) in used.iter().enumerate() {
            if !is_used {
                obs_b[i] = 999.0;
            }
        }
        obs_a[18] = -50.0;
        let acts = [[0.3f32; ACT_DIM]; 3];
        let codes = [[1, 2, 3, 4, 5], [0, 0, 0, 0, 0], [7, 10, 10, 31, 255]];
        let (mut la, mut lb) = ([0.0; 3], [0.0; 3]);
        net.score_actions(&obs_a, &acts, &codes, &mut la);
        net.score_actions(&obs_b, &acts, &codes, &mut lb);
        assert_eq!(la, lb);
    }

    #[test]
    fn rejects_malformed_truncated_trailing_and_non_finite_payloads() {
        let base_spec = random_spec(7, Ruleset::NoMercy, 4, FastRolloutQuant::Int8, 8, 8);
        let base = pack_test_mdfr1(&base_spec);
        assert!(FastRolloutNet::from_bytes(&base).is_ok());

        // Short header
        assert!(FastRolloutNet::from_bytes(&base[..HEADER_BYTES - 1]).is_err());
        // Truncated payload
        assert!(FastRolloutNet::from_bytes(&base[..base.len() - 1]).is_err());
        // Trailing bytes
        let mut trailing = base.clone();
        trailing.push(0);
        assert!(FastRolloutNet::from_bytes(&trailing).is_err());

        // Bad magic
        let mut bad = base.clone();
        bad[0] = b'X';
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // Bad version
        let mut bad = base.clone();
        bad[8] = 2;
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // Bad ruleset
        let mut bad = base.clone();
        bad[9] = 9;
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // Bad player counts (1 and 5)
        for p in [1u8, 5u8] {
            let mut bad = base.clone();
            bad[10] = p;
            assert!(FastRolloutNet::from_bytes(&bad).is_err());
        }

        // Bad quant (1 is f16, unsupported in MDFR1)
        let mut bad = base.clone();
        bad[11] = 1;
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // Non-zero header flags
        let mut bad = base.clone();
        bad[30..32].copy_from_slice(&1u16.to_le_bytes());
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // Bad num_flag_bits (0 and 9)
        for nf in [0u16, 9u16] {
            let mut bad = base.clone();
            bad[28..30].copy_from_slice(&nf.to_le_bytes());
            assert!(FastRolloutNet::from_bytes(&bad).is_err());
        }

        // Duplicate obs_index
        let mut bad = base.clone();
        bad[HEADER_BYTES..HEADER_BYTES + 2].copy_from_slice(&5u16.to_le_bytes());
        bad[HEADER_BYTES + 2..HEADER_BYTES + 4].copy_from_slice(&5u16.to_le_bytes());
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // Unsorted obs_index (descending)
        let mut bad = base.clone();
        bad[HEADER_BYTES..HEADER_BYTES + 2].copy_from_slice(&2u16.to_le_bytes());
        bad[HEADER_BYTES + 2..HEADER_BYTES + 4].copy_from_slice(&1u16.to_le_bytes());
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // Out-of-range obs_index (256)
        let mut bad = base.clone();
        let last_idx_off = HEADER_BYTES + (FAST_OBS_DIM - 1) * 2;
        bad[last_idx_off..last_idx_off + 2].copy_from_slice(&(OBS_DIM as u16).to_le_bytes());
        assert!(FastRolloutNet::from_bytes(&bad).is_err());

        // 0 * inf non-finite scale on an all-zero int8 row!
        let mut zero_row_spec = random_spec(9, Ruleset::Classic, 2, FastRolloutQuant::Int8, 8, 8);
        zero_row_spec.state_fc1_w[..FAST_OBS_DIM].fill(0.0);
        let mut inf_scale = pack_test_mdfr1(&zero_row_spec);
        let scale_off = HEADER_BYTES + FAST_OBS_DIM * 2;
        inf_scale[scale_off..scale_off + 4].copy_from_slice(&f32::INFINITY.to_le_bytes());
        assert!(FastRolloutNet::from_bytes(&inf_scale).is_err());

        // Huge finite scale * 127 overflowing to +inf during dequantization!
        let mut overflow_scale = base.clone();
        overflow_scale[scale_off..scale_off + 4].copy_from_slice(&(f32::MAX / 2.0).to_le_bytes());
        let first_step_off = scale_off + 8 * 4;
        overflow_scale[first_step_off] = 127u8;
        assert!(FastRolloutNet::from_bytes(&overflow_scale).is_err());

        // NaN in act_bias (last f32 of file)
        let mut nan_bias = base.clone();
        let n = nan_bias.len();
        nan_bias[n - 4..n].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(FastRolloutNet::from_bytes(&nan_bias).is_err());
    }

    #[test]
    fn score_state_and_pick_state_action_match_manual_encoding() {
        let spec = random_spec(42, Ruleset::NoMercy, 4, FastRolloutQuant::Int8, 48, 32);
        let net = FastRolloutNet::from_bytes(&pack_test_mdfr1(&spec)).unwrap();

        let mut state = GameState::new(Ruleset::NoMercy, 4, 123);
        assert!(net.fits(&state));
        let mut rng = Rng::from_seed(456);
        let mut checked = 0usize;

        for _ in 0..80 {
            if state.is_terminal() {
                break;
            }
            let legal = state.legal_actions();
            if legal.is_empty() {
                break;
            }
            let me = state.decision_player();
            let mut via_state = vec![0.0f32; legal.len()];
            net.score_state(&state, me, &legal, &mut via_state);

            let mut obs = [0.0f32; OBS_DIM];
            encode_obs_v2(&state, me, &mut obs);
            let acts: Vec<[f32; ACT_DIM]> = legal
                .iter()
                .map(|&a| {
                    let mut row = [0.0f32; ACT_DIM];
                    encode_action(&state, me, a, &mut row);
                    row
                })
                .collect();
            let codes: Vec<[u8; CODE_DIM]> = legal
                .iter()
                .map(|&a| encode_action_codes(&state, me, a))
                .collect();
            let mut via_raw = vec![0.0f32; legal.len()];
            net.score_actions(&obs, &acts, &codes, &mut via_raw);
            assert_eq!(via_state, via_raw);

            let greedy = net.pick_state_action(&state, me, &legal, 0.0, None).unwrap();
            let greedy_idx = net.pick_action(&obs, &acts, &codes).unwrap();
            assert_eq!(greedy, legal[greedy_idx]);

            let sampled = net
                .pick_state_action(&state, me, &legal, 0.5, Some(&mut rng))
                .unwrap();
            assert!(legal.contains(&sampled));

            state.step(sampled);
            checked += 1;
        }
        assert!(checked >= 20, "expected at least 20 decisions, got {checked}");
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    #[ignore]
    fn micro_benchmark_native_latency() {
        let spec = random_spec(77, Ruleset::NoMercy, 4, FastRolloutQuant::Int8, 48, 32);
        let net = FastRolloutNet::from_bytes(&pack_test_mdfr1(&spec)).unwrap();

        let mut rng = Rng::from_seed(88);
        let obs: [f32; OBS_DIM] = std::array::from_fn(|_| rng.next_normal() as f32 * 0.5);
        let acts: [[f32; ACT_DIM]; 12] =
            std::array::from_fn(|_| std::array::from_fn(|_| rng.next_normal() as f32 * 0.3));
        let codes: [[u8; CODE_DIM]; 12] =
            std::array::from_fn(|i| [(i % 8) as u8, (i % 11) as u8, ((i + 3) % 11) as u8, (i % 32) as u8, (i * 21) as u8]);
        let mut logits = [0.0f32; 12];

        // Warmup
        for _ in 0..200 {
            net.score_actions(&obs, &acts, &codes, &mut logits);
        }

        let iters = 10_000usize;
        let t0 = std::time::Instant::now();
        let mut checksum = 0.0f32;
        for _ in 0..iters {
            net.score_actions(&obs, &acts, &codes, &mut logits);
            checksum += logits[0];
        }
        let elapsed = t0.elapsed();
        assert!(checksum.is_finite());
        let us_per_decision = elapsed.as_secs_f64() * 1e6 / (iters as f64);
        eprintln!(
            "MDFR1 (48x32, 12 actions) latency: {:.3} us/decision ({iters} iters in {:?})",
            us_per_decision, elapsed
        );
        // Only enforce strict latency budget in optimized builds.
        if !cfg!(debug_assertions) {
            assert!(
                us_per_decision < 20.0,
                "expected < 20 us/decision in release, got {us_per_decision:.3} us"
            );
        }
    }

    #[test]
    fn sample_action_handles_empty_single_greedy_and_large_action_lists() {
        let spec = random_spec(51, Ruleset::Classic, 2, FastRolloutQuant::Fp32, 12, 8);
        let net = FastRolloutNet::from_bytes(&pack_test_mdfr1(&spec)).unwrap();
        let obs = [0.1f32; OBS_DIM];
        let mut rng = Rng::from_seed(52);

        assert_eq!(net.pick_action(&obs, &[], &[]), None);
        assert_eq!(net.sample_action(&obs, &[], &[], 1.0, &mut rng), None);

        let single_act = [[0.2f32; ACT_DIM]];
        let single_code = [[1, 2, 3, 4, 5]];
        assert_eq!(net.pick_action(&obs, &single_act, &single_code), Some(0));
        assert_eq!(
            net.sample_action(&obs, &single_act, &single_code, 1.0, &mut rng),
            Some(0)
        );

        // Exercise > STACK_MAX_ACTIONS heap path in sample_action.
        let n = STACK_MAX_ACTIONS + 12;
        let acts: Vec<[f32; ACT_DIM]> = (0..n)
            .map(|i| std::array::from_fn(|k| ((i + k) % 13) as f32 * 0.05))
            .collect();
        let codes: Vec<[u8; CODE_DIM]> = (0..n)
            .map(|i| [(i % 8) as u8, (i % 11) as u8, (i % 11) as u8, (i % 32) as u8, i as u8])
            .collect();
        let greedy = net.pick_action(&obs, &acts, &codes).unwrap();
        assert_eq!(
            net.sample_action(&obs, &acts, &codes, 0.0, &mut rng),
            Some(greedy)
        );
        assert_eq!(
            net.sample_action(&obs, &acts, &codes, f32::NAN, &mut rng),
            Some(greedy)
        );
        let sampled = net.sample_action(&obs, &acts, &codes, 0.7, &mut rng).unwrap();
        assert!(sampled < n);
    }

    #[test]
    fn flag_bits_above_num_flag_bits_are_ignored() {
        let mut spec = random_spec(61, Ruleset::NoMercy, 4, FastRolloutQuant::Int8, 8, 8);
        spec.num_flag_bits = 5;
        let mut rng = Rng::from_seed(62);
        spec.flags_proj = random_vec(&mut rng, spec.emb_dim * spec.num_flag_bits, 0.2);
        let net = FastRolloutNet::from_bytes(&pack_test_mdfr1(&spec)).unwrap();

        let obs = [0.3f32; OBS_DIM];
        let acts = [[0.2f32; ACT_DIM]; 2];
        // Lower 5 bits identical (0b0001_0101), upper 3 bits differ.
        let codes = [[1, 2, 3, 4, 0b0001_0101], [1, 2, 3, 4, 0b1111_0101]];
        let mut logits = [0.0f32; 2];
        net.score_actions(&obs, &acts, &codes, &mut logits);
        assert_eq!(logits[0], logits[1]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn python_mdfr1_parity_vectors_if_provided() {
        let Ok(path) = std::env::var("MDFR1_PARITY_JSON") else {
            return;
        };
        let raw = std::fs::read_to_string(&path).expect("read MDFR1_PARITY_JSON");
        let parsed = crate::json::parse_json(&raw).expect("parse MDFR1_PARITY_JSON");
        let cases = parsed.as_array().expect("top-level JSON array");
        assert!(!cases.is_empty());

        let mut overall_max_diff = 0.0f32;
        for case in cases {
            let name = case.get_str("name").unwrap();
            let bin_path = case.get_str("bin_path").unwrap();
            let want_bytes = case.get_u64("byte_size").unwrap() as usize;
            let want_ruleset = Ruleset::from_str(case.get_str("ruleset").unwrap()).unwrap();
            let want_players = case.get_u64("num_players").unwrap() as usize;
            let want_quant = match case.get_str("quant").unwrap() {
                "fp32" => FastRolloutQuant::Fp32,
                "int8" => FastRolloutQuant::Int8,
                other => panic!("unexpected quant {other}"),
            };
            let want_h = case.get_u64("state_hidden").unwrap() as usize;
            let want_d = case.get_u64("emb_dim").unwrap() as usize;
            let want_nf = case.get_u64("num_flag_bits").unwrap() as usize;

            let raw_bytes = std::fs::read(bin_path).expect("read .mdfr");
            assert_eq!(raw_bytes.len(), want_bytes, "{name} byte size");
            let net = FastRolloutNet::from_file(bin_path).expect("load Python-packed MDFR1");
            assert_eq!(net.ruleset, want_ruleset, "{name} ruleset");
            assert_eq!(net.num_players, want_players, "{name} num_players");
            assert_eq!(net.quant, want_quant, "{name} quant");
            assert_eq!(net.state_hidden, want_h, "{name} state_hidden");
            assert_eq!(net.emb_dim, want_d, "{name} emb_dim");
            assert_eq!(net.num_flag_bits, want_nf, "{name} num_flag_bits");

            let obs_batch = case.get_array("obs").unwrap();
            let acts_batch = case.get_array("acts").unwrap();
            let codes_batch = case.get_array("codes").unwrap();
            let want_logits_batch = case.get_array("expected_logits").unwrap();

            let mut case_max_diff = 0.0f32;
            for b in 0..obs_batch.len() {
                let obs: Vec<f32> = obs_batch[b]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_f64().unwrap() as f32)
                    .collect();
                let acts: Vec<[f32; ACT_DIM]> = acts_batch[b]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| {
                        let arr = row.as_array().unwrap();
                        std::array::from_fn(|k| arr[k].as_f64().unwrap() as f32)
                    })
                    .collect();
                let codes: Vec<[u8; CODE_DIM]> = codes_batch[b]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| {
                        let arr = row.as_array().unwrap();
                        std::array::from_fn(|k| arr[k].as_u64().unwrap() as u8)
                    })
                    .collect();
                let want: Vec<f32> = want_logits_batch[b]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_f64().unwrap() as f32)
                    .collect();

                let mut got = vec![0.0f32; acts.len()];
                net.score_actions(&obs, &acts, &codes, &mut got);
                for (&g, &w) in got.iter().zip(&want) {
                    let diff = (g - w).abs();
                    case_max_diff = case_max_diff.max(diff);
                }
                let got_best = net.pick_action(&obs, &acts, &codes).unwrap();
                let want_best = want
                    .iter()
                    .enumerate()
                    .max_by(|(_, a), (_, b)| a.total_cmp(b))
                    .unwrap()
                    .0;
                assert_eq!(got_best, want_best, "{name} batch {b} argmax mismatch");
            }
            overall_max_diff = overall_max_diff.max(case_max_diff);
            eprintln!(
                "Python parity [{name}] ({want_bytes} B, {}): max_abs_diff = {case_max_diff:.3e}",
                want_quant.name()
            );
            assert!(
                case_max_diff < 1e-5,
                "{name}: Python vs Rust max_abs_diff = {case_max_diff:.3e} >= 1e-5"
            );
        }
        eprintln!("Python parity overall max_abs_diff = {overall_max_diff:.3e}");
    }

    #[test]
    fn sample_from_logits_never_picks_zero_weight_action_at_u_zero() {
        // Exact u == 0.0 must skip -inf, NaN, and underflowed (exp -> 0.0) logits.
        assert_eq!(sample_from_logits_u(&[f32::NEG_INFINITY, 0.0], 1.0, 0.0), 1);
        assert_eq!(sample_from_logits_u(&[f32::NEG_INFINITY, -1e20, 0.0], 1.0, 0.0), 2);
        assert_eq!(sample_from_logits_u(&[f32::NAN, f32::NEG_INFINITY, 0.0], 1.0, 0.0), 2);
        assert_eq!(sample_from_logits_u(&[f32::NEG_INFINITY, 0.0], 1.0, 1.0 - f64::EPSILON), 1);

        // Direct RNG-driven calls must also never pick the -inf action.
        let mut rng = Rng::from_seed(12345);
        for _ in 0..256 {
            assert_eq!(sample_from_logits(&[f32::NEG_INFINITY, 0.0], 1.0, &mut rng), 1);
            assert_eq!(sample_from_logits(&[f32::NEG_INFINITY, -1e20, 0.0], 0.5, &mut rng), 2);
        }
    }

    #[test]
    #[should_panic(expected = "shorter than obs_dim")]
    fn score_actions_checks_obs_len_even_when_acts_empty() {
        let net = FastRolloutNet::test_random(11, Ruleset::Classic, 2, FastRolloutQuant::Fp32, 8, 8);
        let short_obs = [0.0f32; OBS_DIM - 1];
        net.score_actions(&short_obs, &[], &[], &mut []);
    }

    #[test]
    fn choose_state_action_fast_paths_matches_game_and_reads_no_hidden_hands() {
        let net = FastRolloutNet::test_random(44, Ruleset::NoMercy, 4, FastRolloutQuant::Int8, 48, 32);
        assert!(net.matches_game(Ruleset::NoMercy, 4));
        assert!(!net.matches_game(Ruleset::Classic, 4));
        assert!(!net.matches_game(Ruleset::NoMercy, 2));

        let mut state = GameState::new(Ruleset::NoMercy, 4, 77);
        let mut rng = Rng::from_seed(999);

        // Single-action fast-path consumes zero RNG draws.
        let rng_before = rng.clone();
        let single = [Action::EndTurn];
        assert_eq!(
            net.choose_state_action(&state, state.decision_player(), &single, 0.7, &mut rng),
            Action::EndTurn
        );
        assert_eq!(rng, rng_before);

        // Greedy (temp <= 0 or NaN) consumes zero RNG draws and matches pick_state_action.
        let legal = state.legal_actions();
        assert!(legal.len() > 1);
        let me = state.decision_player();
        let want_greedy = net.pick_state_action(&state, me, &legal, 0.0, None).unwrap();
        for temp in [0.0f32, -1.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let rng_snap = rng.clone();
            let got = net.choose_state_action(&state, me, &legal, temp, &mut rng);
            assert_eq!(got, want_greedy);
            assert_eq!(rng, rng_snap);
        }

        // Hidden-hand invariance: determinizing opponent hands & draw pile never changes choice.
        let mut det_rng = Rng::from_seed(1234);
        let other = state.determinize(me, &mut det_rng);
        let mut rng_a = Rng::from_seed(555);
        let mut rng_b = Rng::from_seed(555);
        assert_eq!(
            net.choose_state_action(&state, me, &legal, 0.0, &mut rng_a),
            net.choose_state_action(&other, me, &legal, 0.0, &mut rng_b)
        );
        assert_eq!(
            net.choose_state_action(&state, me, &legal, 0.6, &mut rng_a),
            net.choose_state_action(&other, me, &legal, 0.6, &mut rng_b)
        );

        // Advance a bit and verify sampled actions are always legal.
        for _ in 0..20 {
            if state.is_terminal() {
                break;
            }
            let legal = state.legal_actions();
            if legal.is_empty() {
                break;
            }
            let acting = state.decision_player();
            let a = net.choose_state_action(&state, acting, &legal, 0.5, &mut rng);
            assert!(legal.contains(&a));
            state.step(a);
        }
    }
}
