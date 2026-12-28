//! Matrix kernels behind the network: layers, norms and SiLU, for one position or for many at once.
//!
//! Every path adds the same products in the same order and never fuses a multiply with an add, so WASM
//! `simd128`, AVX2 and plain Rust give the same bits, and a position's odds do not depend on its batch.

/// Positions evaluated side by side: two registers of the machine this is built for.
pub(super) const LANES: usize = if cfg!(target_arch = "wasm32") { 8 } else { 16 };
/// Lanes for a last batch that would leave half of `LANES` empty.
pub(super) const HALF: usize = LANES / 2;
/// Rows multiplied together. With two registers a row, this many keep the adders busy.
const ROWS: usize = 4;
const DOT: usize = 8;

/// PyTorch's default `LayerNorm` epsilon.
const NORM_EPS: f32 = 1e-5;

/// Two kernels over `R` rows of `n` weights each, `n` apart, written once for every instruction set.
///
/// `tile` multiplies them with a panel of `C` registers per input and stores `R` rows of sums.
/// `dots` multiplies them with one position and stores each row's `DOT` partial sums.
///
/// # Safety
/// `w` holds `R * n` weights. For `tile`, `x` holds `n` and `out` `R` rows of `C` registers. For `dots`,
/// `x` holds `n` numbers, `n` is a multiple of `DOT` and `out` holds `R * DOT`.
#[allow(unused_macros)]
macro_rules! kernels {
    ($(#[$attr:meta])* $v:ty, $width:expr, $zero:expr, $splat:expr, $load:path, $store:path, $add:path, $mul:path) => {
        $(#[$attr])*
        pub unsafe fn tile<const R: usize, const C: usize>(w: *const f32, x: *const f32, n: usize, out: *mut f32) {
            let mut sums = [[$zero; C]; R];
            for k in 0..n {
                let mut input = [$zero; C];
                for c in 0..C {
                    input[c] = $load(x.add((k * C + c) * $width).cast());
                }
                for r in 0..R {
                    let weight = $splat(w.add(r * n + k));
                    for c in 0..C {
                        sums[r][c] = $add(sums[r][c], $mul(weight, input[c]));
                    }
                }
            }
            for r in 0..R {
                for c in 0..C {
                    $store(out.add((r * C + c) * $width).cast(), sums[r][c]);
                }
            }
        }

        $(#[$attr])*
        pub unsafe fn dots<const R: usize>(w: *const f32, stride: usize, x: *const f32, n: usize, out: *mut f32) {
            const PARTS: usize = super::DOT / $width;
            let mut sums = [[$zero; PARTS]; R];
            for k in (0..n).step_by(super::DOT) {
                for c in 0..PARTS {
                    let input = $load(x.add(k + c * $width).cast());
                    for r in 0..R {
                        let weight: $v = $load(w.add(r * stride + k + c * $width).cast());
                        sums[r][c] = $add(sums[r][c], $mul(weight, input));
                    }
                }
            }
            for r in 0..R {
                for c in 0..PARTS {
                    $store(out.add(r * super::DOT + c * $width).cast(), sums[r][c]);
                }
            }
        }
    };
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use core::arch::wasm32::*;

    pub const WIDTH: usize = 4;
    kernels!(v128, 4, f32x4_splat(0.0), |p: *const f32| v128_load32_splat(p.cast()), v128_load, v128_store, f32x4_add, f32x4_mul);

    /// `x * sigmoid(x)` on four numbers, bit for bit what the scalar code gives with this target's `expf`,
    /// which is fdlibm's: `exp(x) = 2^k * exp(r)` with `|r| <= ln 2 / 2` and a rational fit for `exp(r)`.
    #[inline]
    pub fn silu(v: v128) -> v128 {
        let one = f32x4_splat(1.0);
        let x = f32x4_neg(v);
        let size = f32x4_abs(x);
        let above = |bits: i32| i32x4_gt(size, i32x4_splat(bits));
        // `k` is 0 up to ln 2 / 2, then 1 with the sign of `x` up to 1.04, then rounded.
        let signed = |c: f32| v128_or(f32x4_splat(c), v128_and(x, f32x4_splat(-0.0)));
        let rounded = f32x4_add(f32x4_mul(f32x4_splat(1.442_695), x), signed(0.5));
        let k = v128_bitselect(rounded, signed(1.0), above(0x3F85_1592));
        let k = i32x4_trunc_sat_f32x4(v128_and(k, above(0x3EB1_7218)));
        let kf = f32x4_convert_i32x4(k);
        let hi = f32x4_sub(x, f32x4_mul(kf, f32x4_splat(6.931_457_5e-1)));
        let lo = f32x4_mul(kf, f32x4_splat(1.428_606_8e-6));
        let r = f32x4_sub(hi, lo);
        let rr = f32x4_mul(r, r);
        let fit = f32x4_add(f32x4_splat(1.666_662_5e-1), f32x4_mul(rr, f32x4_splat(-2.766_733_3e-3)));
        let c = f32x4_sub(r, f32x4_mul(rr, fit));
        let y = f32x4_div(f32x4_mul(r, c), f32x4_sub(f32x4_splat(2.0), c));
        let y = f32x4_add(one, f32x4_add(f32x4_sub(y, lo), hi));
        let y = f32x4_mul(y, i32x4_shl(i32x4_add(k, i32x4_splat(127)), 23));
        // Tiny inputs skip the fit.
        let exp = v128_bitselect(y, f32x4_add(one, x), above(0x3900_0000));
        f32x4_mul(v, f32x4_div(one, f32x4_add(one, exp)))
    }

    /// Beyond this `2^k` leaves the range of normal numbers. The scalar code takes over there.
    pub const SILU_LIMIT: f32 = 87.0;
}

#[cfg(target_arch = "x86_64")]
mod simd {
    use core::arch::x86_64::*;

    pub const WIDTH: usize = 8;
    kernels!(
        #[target_feature(enable = "avx2")]
        __m256, 8, _mm256_setzero_ps(), |p: *const f32| _mm256_broadcast_ss(&*p), _mm256_loadu_ps, _mm256_storeu_ps,
        _mm256_add_ps, _mm256_mul_ps
    );
}

mod plain {
    use super::DOT;

    pub fn tile<const R: usize, const L: usize>(w: &[f32], x: &[[f32; L]], out: &mut [[f32; L]]) {
        let n = x.len();
        let rows: [&[f32]; R] = std::array::from_fn(|r| &w[r * n..][..n]);
        let mut sums = [[0.0; L]; R];
        for (k, x) in x.iter().enumerate() {
            for (sum, row) in sums.iter_mut().zip(&rows) {
                let w = row[k];
                sum.iter_mut().zip(x).for_each(|(s, x)| *s += w * x);
            }
        }
        out.copy_from_slice(&sums);
    }

    pub fn dots<const R: usize>(w: &[f32], stride: usize, x: &[f32], out: &mut [[f32; DOT]; R]) {
        for (r, sums) in out.iter_mut().enumerate() {
            for (w, x) in w[r * stride..][..x.len()].chunks_exact(DOT).zip(x.chunks_exact(DOT)) {
                (0..DOT).for_each(|i| sums[i] += w[i] * x[i]);
            }
        }
    }
}

/// Whether the machine can run `simd`.
#[cfg(any(target_arch = "x86_64", all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline]
fn fast() -> bool {
    #[cfg(target_arch = "wasm32")]
    return true;
    #[cfg(target_arch = "x86_64")]
    return std::arch::is_x86_feature_detected!("avx2");
}

/// `R` rows of weights times one panel.
#[inline]
fn tile<const R: usize, const L: usize>(w: &[f32], x: &[[f32; L]], out: &mut [[f32; L]]) {
    assert!(w.len() == R * x.len() && out.len() == R);
    #[cfg(any(target_arch = "x86_64", all(target_arch = "wasm32", target_feature = "simd128")))]
    if fast() {
        let (w, n, x, out) = (w.as_ptr(), x.len(), x.as_ptr().cast(), out.as_mut_ptr().cast());
        // SAFETY: the lengths were just checked, `L` is `C` registers and `fast` checked the machine.
        match L / simd::WIDTH {
            1 if L == simd::WIDTH => return unsafe { simd::tile::<R, 1>(w, x, n, out) },
            2 if L == 2 * simd::WIDTH => return unsafe { simd::tile::<R, 2>(w, x, n, out) },
            _ => {}
        }
    }
    plain::tile::<R, L>(w, x, out)
}

/// The `DOT` partial sums of `R` rows, `stride` apart, times one position.
#[inline]
fn dots<const R: usize>(w: &[f32], stride: usize, x: &[f32]) -> [[f32; DOT]; R] {
    assert!(x.len() % DOT == 0 && stride >= x.len() && w.len() == R * stride);
    let mut out = [[0.0; DOT]; R];
    #[cfg(any(target_arch = "x86_64", all(target_arch = "wasm32", target_feature = "simd128")))]
    if fast() {
        // SAFETY: the lengths were just checked and `fast` checked the machine.
        unsafe { simd::dots::<R>(w.as_ptr(), stride, x.as_ptr(), x.len(), out.as_mut_ptr().cast()) };
        return out;
    }
    plain::dots::<R>(w, stride, x, &mut out);
    out
}

pub(super) struct Linear {
    pub input: usize,
    pub weight: Vec<f32>,
    pub bias: Vec<f32>,
}

impl Linear {
    /// `x` holds `input` numbers per position, and the result `output`. Each block of weights meets every
    /// position before the next is read, since the weights outgrow the cache.
    pub fn run(&self, x: &[f32]) -> Vec<f32> {
        assert_eq!(x.len() % self.input, 0);
        let height = self.bias.len();
        let mut out = vec![0.0; x.len() / self.input * height];
        let whole = height / ROWS * ROWS;
        for r in (0..whole).step_by(ROWS) {
            self.run_rows::<ROWS>(r, x, &mut out);
        }
        (whole..height).for_each(|r| self.run_rows::<1>(r, x, &mut out));
        out
    }

    #[inline]
    fn run_rows<const R: usize>(&self, r: usize, x: &[f32], out: &mut [f32]) {
        let rows = &self.weight[r * self.input..][..R * self.input];
        let whole = self.input / DOT * DOT;
        for (x, out) in x.chunks_exact(self.input).zip(out.chunks_exact_mut(self.bias.len())) {
            let (body, tail) = x.split_at(whole);
            let sums = dots::<R>(rows, self.input, body);
            // The partial sums are added in order, all rows at once.
            let mut totals: [f32; R] = std::array::from_fn(|i| sums[i][0]);
            for part in 1..DOT {
                (0..R).for_each(|i| totals[i] += sums[i][part]);
            }
            for (i, total) in totals.into_iter().enumerate() {
                let rest: f32 = rows[i * self.input + whole..][..tail.len()].iter().zip(tail).map(|(w, x)| w * x).sum();
                out[r + i] = total + rest + self.bias[r + i];
            }
        }
    }

    /// `x` holds one panel of `input` rows per batch, and so does the result with `output` rows. Each block of
    /// weights meets every batch before the next is read, since the weights outgrow the cache and the panels
    /// do not.
    pub fn run_wide<const L: usize>(&self, x: &[[f32; L]]) -> Vec<[f32; L]> {
        let height = self.bias.len();
        let mut out = vec![[0.0; L]; x.len() / self.input * height];
        let whole = height / ROWS * ROWS;
        for r in (0..whole).step_by(ROWS) {
            let block = &self.weight[r * self.input..][..ROWS * self.input];
            for (x, out) in x.chunks_exact(self.input).zip(out.chunks_exact_mut(height)) {
                tile::<ROWS, L>(block, x, &mut out[r..r + ROWS]);
            }
        }
        for r in whole..height {
            let row = &self.weight[r * self.input..][..self.input];
            for (x, out) in x.chunks_exact(self.input).zip(out.chunks_exact_mut(height)) {
                tile::<1, L>(row, x, &mut out[r..r + 1]);
            }
        }
        for out in out.chunks_exact_mut(height) {
            for (sums, b) in out.iter_mut().zip(&self.bias) {
                sums.iter_mut().for_each(|s| *s += b);
            }
        }
        out
    }

    /// `run_wide` for inputs that are mostly zero in every position. Leaving those out changes no sum.
    pub fn run_sparse<const L: usize>(&self, x: &[[f32; L]]) -> Vec<[f32; L]> {
        let mut used: Vec<usize> = (0..self.input)
            .filter(|&k| x.iter().skip(k).step_by(self.input).any(|row| row.iter().any(|&v| v != 0.0)))
            .collect();
        if used.is_empty() {
            used.push(0);
        }
        let mut weight = Vec::with_capacity(used.len() * self.bias.len());
        for row in self.weight.chunks_exact(self.input) {
            weight.extend(used.iter().map(|&k| row[k]));
        }
        let mut inputs = Vec::with_capacity(x.len() / self.input * used.len());
        for x in x.chunks_exact(self.input) {
            inputs.extend(used.iter().map(|&k| x[k]));
        }
        Self { input: used.len(), weight, bias: self.bias.clone() }.run_wide(&inputs)
    }
}

pub(super) struct Norm {
    pub gain: Vec<f32>,
    pub bias: Vec<f32>,
}

impl Norm {
    pub fn run(&self, x: &mut [f32]) {
        for x in x.chunks_exact_mut(self.gain.len()) {
            let n = x.len() as f32;
            let mean = x.iter().sum::<f32>() / n;
            let variance = x.iter().map(|v| (v - mean) * (v - mean)).sum::<f32>() / n;
            let scale = 1.0 / (variance + NORM_EPS).sqrt();
            for ((v, g), b) in x.iter_mut().zip(&self.gain).zip(&self.bias) {
                *v = (*v - mean) * scale * g + b;
            }
        }
    }

    pub fn run_wide<const L: usize>(&self, x: &mut [[f32; L]]) {
        for x in x.chunks_exact_mut(self.gain.len()) {
            let n = x.len() as f32;
            let (mut mean, mut scale) = ([0.0f32; L], [0.0f32; L]);
            x.iter().for_each(|row| mean.iter_mut().zip(row).for_each(|(m, v)| *m += v));
            mean.iter_mut().for_each(|m| *m /= n);
            x.iter().for_each(|row| (0..L).for_each(|i| scale[i] += (row[i] - mean[i]) * (row[i] - mean[i])));
            scale.iter_mut().for_each(|s| *s = 1.0 / (*s / n + NORM_EPS).sqrt());
            for ((row, g), b) in x.iter_mut().zip(&self.gain).zip(&self.bias) {
                (0..L).for_each(|i| row[i] = (row[i] - mean[i]) * scale[i] * g + b);
            }
        }
    }
}

pub(super) fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

pub(super) fn silu(x: &mut [f32]) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    let x = {
        use core::arch::wasm32::*;
        let mut fours = x.chunks_exact_mut(4);
        for four in &mut fours {
            // SAFETY: `four` is four numbers long, and these loads and stores need no alignment.
            let v = unsafe { v128_load(four.as_ptr().cast()) };
            if i32x4_all_true(f32x4_lt(f32x4_abs(v), f32x4_splat(simd::SILU_LIMIT))) {
                unsafe { v128_store(four.as_mut_ptr().cast(), simd::silu(v)) };
            } else {
                four.iter_mut().for_each(|v| *v *= sigmoid(*v));
            }
        }
        fours.into_remainder()
    };
    x.iter_mut().for_each(|v| *v *= sigmoid(*v));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::Rng;

    fn random(rng: &mut Rng, n: usize) -> Vec<f32> {
        (0..n).map(|_| rng.next_normal() as f32).collect()
    }

    fn layer(rng: &mut Rng, input: usize, output: usize) -> Linear {
        Linear { input, weight: random(rng, input * output), bias: random(rng, output) }
    }

    /// `batches` panels in which about a third of the inputs are used.
    fn panels<const L: usize>(rng: &mut Rng, input: usize, batches: usize) -> Vec<[f32; L]> {
        let used: Vec<bool> = (0..input).map(|_| rng.gen_range(3) == 0).collect();
        (0..batches * input)
            .map(|k| std::array::from_fn(|_| if used[k % input] { rng.next_normal() as f32 } else { 0.0 }))
            .collect()
    }

    fn check_wide<const L: usize>(rng: &mut Rng, input: usize, output: usize, batches: usize) {
        let net = layer(rng, input, output);
        let x = panels::<L>(rng, input, batches);
        let got = net.run_wide(&x);
        assert_eq!(got, net.run_sparse(&x));
        for (b, x) in x.chunks_exact(input).enumerate() {
            for (r, row) in net.weight.chunks_exact(input).enumerate() {
                for lane in 0..L {
                    let sum = row.iter().zip(x).fold(0.0, |sum, (w, x)| sum + w * x[lane]);
                    assert_eq!(got[b * output + r][lane], sum + net.bias[r], "{input}x{output} lanes {L}");
                }
            }
        }
    }

    #[test]
    fn batches_match_one_sum_at_a_time_to_the_bit() {
        let mut rng = Rng::from_seed(5);
        for (input, output, batches) in [(1, 1, 1), (7, 4, 2), (24, 13, 3), (64, 9, 1), (33, 6, 5)] {
            check_wide::<HALF>(&mut rng, input, output, batches);
            check_wide::<LANES>(&mut rng, input, output, batches);
            check_wide::<3>(&mut rng, input, output, batches);
        }
        let net = layer(&mut rng, 5, 3);
        let zero = net.run_sparse(&[[0.0; LANES]; 10]);
        assert_eq!(zero, [&net.bias[..], &net.bias[..]].concat().iter().map(|&b| [b; LANES]).collect::<Vec<_>>());
    }

    #[test]
    fn rows_match_eight_partial_sums_to_the_bit() {
        let mut rng = Rng::from_seed(6);
        for (input, output) in [(1, 1), (8, 4), (12, 5), (24, 7), (61, 10), (96, 1)] {
            let net = layer(&mut rng, input, output);
            let x = random(&mut rng, input);
            let want: Vec<f32> = net
                .weight
                .chunks_exact(input)
                .zip(&net.bias)
                .map(|(row, b)| {
                    let mut sums = [0.0f32; DOT];
                    let whole = input / DOT * DOT;
                    (0..whole).for_each(|k| sums[k % DOT] += row[k] * x[k]);
                    let tail: f32 = (whole..input).map(|k| row[k] * x[k]).sum();
                    sums.iter().sum::<f32>() + tail + b
                })
                .collect();
            assert_eq!(net.run(&x), want, "{input}x{output}");
            let other = random(&mut rng, input);
            let both = net.run(&[&x[..], &other[..]].concat());
            assert_eq!(both, [want, net.run(&other)].concat());
        }
    }

    #[test]
    fn plain_code_matches_the_fast_path() {
        let mut rng = Rng::from_seed(7);
        let (w, x) = (random(&mut rng, 4 * 24), panels::<LANES>(&mut rng, 24, 1));
        let (mut a, mut b) = ([[0.0; LANES]; 4], [[0.0; LANES]; 4]);
        tile::<4, LANES>(&w, &x, &mut a);
        plain::tile::<4, LANES>(&w, &x, &mut b);
        assert_eq!(a, b);
        let one = random(&mut rng, 24);
        let mut slow = [[0.0; DOT]; 4];
        plain::dots::<4>(&w, 24, &one, &mut slow);
        assert_eq!(dots::<4>(&w, 24, &one), slow);
    }
}
