//! HDR10+ (SMPTE ST 2094-40, profile A) statistics from decoded PQ frames.
//!
//! Frames arrive as limited-range BT.2020 `yuv444p10le`. Per frame we measure the maxRGB
//! histogram (12-bit PQ code values), MaxScl and the average maxRGB, plus a small thumbnail
//! for scene-cut detection. Scenes get one set of values; `build_json` writes the
//! hdr10plus_tool / Samsung JSON that the inject step (and other tools) read.

use std::collections::VecDeque;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

/// The nine percentages HDR10+ requires.
pub const DIST_INDEX: [u8; 9] = [1, 5, 10, 25, 50, 75, 90, 95, 99];

const QBITS: u32 = 12;
pub const QMAX: usize = (1 << QBITS) - 1;
pub const NBINS: usize = QMAX + 1;

pub const THUMB_W: usize = 32;
pub const THUMB_H: usize = 18;

/// SMPTE ST 2084 EOTF: normalized PQ signal (0..1) → cd/m².
pub fn pq_to_nits(e: f64) -> f64 {
    let m1 = 2610.0 / 16384.0;
    let m2 = 2523.0 / 4096.0 * 128.0;
    let c1 = 3424.0 / 4096.0;
    let c2 = 2413.0 / 4096.0 * 32.0;
    let c3 = 2392.0 / 4096.0 * 32.0;
    let p = e.clamp(0.0, 1.0).powf(1.0 / m2);
    10000.0 * ((p - c1).max(0.0) / (c2 - c3 * p)).powf(1.0 / m1)
}

/// PQ code value (12 bit) → nits.
pub fn lut() -> &'static [f64; NBINS] {
    static LUT: OnceLock<[f64; NBINS]> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut t = [0.0; NBINS];
        for (i, v) in t.iter_mut().enumerate() {
            *v = pq_to_nits(i as f64 / QMAX as f64);
        }
        t
    })
}

/// Last bin at or below 100 nits.
fn nits100_bin() -> usize {
    lut().iter().rposition(|&n| n <= 100.0).unwrap_or(0)
}

/// nits → HDR10+ integer unit (0.1 cd/m²), clamped to 0..100000.
pub fn to_meta(nits: f64) -> u32 {
    (nits * 10.0).round_ties_even().clamp(0.0, 100_000.0) as u32
}

/// nits at `pct` % of the histogram (first bin whose cumulative count reaches it).
fn hist_percentile(cdf: &[u64], total: u64, pct: f64) -> f64 {
    let target = pct / 100.0 * total as f64;
    let idx = cdf.partition_point(|&c| (c as f64) < target);
    lut()[idx.min(QMAX)]
}

#[derive(Clone, Debug, PartialEq)]
pub struct FrameStats {
    pub maxscl: [f64; 3],
    pub avg: f64,
    /// nits at DIST_INDEX percentages
    pub p: [f64; 9],
    pub p9998: f64,
    pub p9999: f64,
    /// % of pixels at or below 100 nits
    pub y100: f64,
}

pub struct FrameResult {
    pub hist: Vec<u64>,
    pub stats: FrameStats,
    /// Y', Cb, Cr block means, THUMB_H×THUMB_W each
    pub thumb: Vec<f32>,
}

/// One planar yuv444p10le frame (little-endian u16 samples, Y then Cb then Cr).
pub fn analyse_frame(buf: &[u8], w: usize, h: usize) -> FrameResult {
    let n = w * h;
    let lut = lut();
    let sample = |plane: usize, i: usize| -> f32 {
        let o = (plane * n + i) * 2;
        u16::from_le_bytes([buf[o], buf[o + 1]]) as f32
    };
    let q = |v: f32| -> usize { ((v.clamp(0.0, 1.0) * QMAX as f32) + 0.5) as usize };

    let mut hist = vec![0u64; NBINS];
    let mut maxq = [0usize; 3];
    let (by, bx) = ((h / THUMB_H).max(1), (w / THUMB_W).max(1));
    let mut thumb = vec![0f32; 3 * THUMB_H * THUMB_W];
    for row in 0..h {
        let ty = row / by;
        for col in 0..w {
            let i = row * w + col;
            let y = (sample(0, i) - 64.0) * (1.0 / 876.0);
            let cb = (sample(1, i) - 512.0) * (1.0 / 896.0);
            let cr = (sample(2, i) - 512.0) * (1.0 / 896.0);
            // BT.2020 non-constant luminance Y'CbCr → R'G'B' (still PQ encoded)
            let r = q(y + 1.4746 * cr);
            let g = q(y - 0.16455 * cb - 0.57135 * cr);
            let b = q(y + 1.8814 * cb);
            maxq[0] = maxq[0].max(r);
            maxq[1] = maxq[1].max(g);
            maxq[2] = maxq[2].max(b);
            // PQ is monotonic, so the max in PQ is the max in linear light
            hist[r.max(g).max(b)] += 1;
            let tx = col / bx;
            if ty < THUMB_H && tx < THUMB_W {
                let t = ty * THUMB_W + tx;
                thumb[t] += y;
                thumb[THUMB_H * THUMB_W + t] += cb;
                thumb[2 * THUMB_H * THUMB_W + t] += cr;
            }
        }
    }
    let scale = 1.0 / (by * bx) as f32;
    thumb.iter_mut().for_each(|v| *v *= scale);

    let total: u64 = hist.iter().sum();
    let cdf = cumsum(&hist);
    let avg = hist.iter().zip(lut.iter()).map(|(&c, &l)| c as f64 * l).sum::<f64>() / total.max(1) as f64;
    let mut p = [0.0; 9];
    for (k, pct) in DIST_INDEX.iter().enumerate() {
        p[k] = hist_percentile(&cdf, total, *pct as f64);
    }
    let stats = FrameStats {
        maxscl: [lut[maxq[0]], lut[maxq[1]], lut[maxq[2]]],
        avg,
        p,
        p9998: hist_percentile(&cdf, total, 99.98),
        p9999: hist_percentile(&cdf, total, 99.99),
        y100: 100.0 * cdf[nits100_bin()] as f64 / total.max(1) as f64,
    };
    FrameResult { hist, stats, thumb }
}

fn cumsum(hist: &[u64]) -> Vec<u64> {
    let mut acc = 0;
    hist.iter()
        .map(|&c| {
            acc += c;
            acc
        })
        .collect()
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneOptions {
    /// One set of values per frame instead of per scene.
    pub per_frame: bool,
    /// Minimum thumbnail difference (PQ units) for a cut.
    pub scene_threshold: f32,
    /// A cut must also be this many times the recent average difference.
    pub scene_ratio: f32,
    pub min_scene_len: usize,
    /// "hdr10plus": the LLC slot convention (5 → 99.99 %, 10 → % ≤ 100 nits, 99 → 99.98 %); "plain": literal percentiles.
    pub percentiles: String,
}

impl Default for SceneOptions {
    fn default() -> Self {
        SceneOptions { per_frame: false, scene_threshold: 0.04, scene_ratio: 3.0, min_scene_len: 8, percentiles: "hdr10plus".into() }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct LuminanceDistributions {
    pub distribution_index: Vec<u8>,
    pub distribution_values: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct LuminanceParameters {
    #[serde(rename = "AverageRGB")]
    pub average_rgb: u32,
    pub luminance_distributions: LuminanceDistributions,
    pub max_scl: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Values {
    pub lum: LuminanceParameters,
}

pub struct Scene {
    pub first: usize,
    pub len: usize,
    pub values: Values,
}

/// Groups frames into scenes and computes each scene's values.
pub struct SceneBuilder {
    opts: SceneOptions,
    pub frames: Vec<FrameStats>,
    pub scenes: Vec<Scene>,
    cur_start: usize,
    cur_hist: Vec<u64>,
    prev_thumb: Option<Vec<f32>>,
    recent: VecDeque<f32>,
}

impl SceneBuilder {
    pub fn new(opts: SceneOptions) -> Self {
        SceneBuilder {
            opts,
            frames: Vec::new(),
            scenes: Vec::new(),
            cur_start: 0,
            cur_hist: vec![0; NBINS],
            prev_thumb: None,
            recent: VecDeque::with_capacity(8),
        }
    }

    fn is_cut(&mut self, thumb: &[f32]) -> bool {
        let Some(prev) = &self.prev_thumb else { return false };
        let plane = THUMB_H * THUMB_W;
        let mean_diff = |k: usize| -> f32 {
            (0..plane).map(|i| (thumb[k * plane + i] - prev[k * plane + i]).abs()).sum::<f32>() / plane as f32
        };
        let score = mean_diff(0) + 0.5 * (mean_diff(1) + mean_diff(2));
        let base = if self.recent.is_empty() { 0.0 } else { self.recent.iter().sum::<f32>() / self.recent.len() as f32 };
        let long_enough = self.frames.len() - self.cur_start >= self.opts.min_scene_len;
        let cut = long_enough && score >= self.opts.scene_threshold && score >= self.opts.scene_ratio * base;
        if cut {
            self.recent.clear();
        } else {
            if self.recent.len() == 8 {
                self.recent.pop_front();
            }
            self.recent.push_back(score);
        }
        cut
    }

    pub fn add(&mut self, f: FrameResult) {
        if self.opts.per_frame {
            let values = self.pack(f.stats.maxscl, f.stats.avg, f.stats.p, f.stats.p9998, f.stats.p9999, f.stats.y100);
            self.scenes.push(Scene { first: self.frames.len(), len: 1, values });
            self.frames.push(f.stats);
            return;
        }
        if self.is_cut(&f.thumb) {
            self.close_scene();
        }
        self.prev_thumb = Some(f.thumb);
        self.frames.push(f.stats);
        for (a, b) in self.cur_hist.iter_mut().zip(f.hist.iter()) {
            *a += b;
        }
    }

    fn close_scene(&mut self) {
        let n = self.frames.len() - self.cur_start;
        if n == 0 {
            return;
        }
        let fr = &self.frames[self.cur_start..];
        let total: u64 = self.cur_hist.iter().sum();
        let cdf = cumsum(&self.cur_hist);
        let mut maxscl = [0.0f64; 3];
        for f in fr {
            for c in 0..3 {
                maxscl[c] = maxscl[c].max(f.maxscl[c]);
            }
        }
        let avg = fr.iter().map(|f| f.avg).sum::<f64>() / n as f64;
        let mut dist = [0.0; 9];
        for (k, pct) in DIST_INDEX.iter().enumerate() {
            dist[k] = hist_percentile(&cdf, total, *pct as f64);
        }
        let p9998 = hist_percentile(&cdf, total, 99.98);
        let p9999 = fr.iter().map(|f| f.p9999).fold(0.0, f64::max);
        let y100 = fr.iter().map(|f| f.y100).sum::<f64>() / n as f64;
        let values = self.pack(maxscl, avg, dist, p9998, p9999, y100);
        self.scenes.push(Scene { first: self.cur_start, len: n, values });
        self.cur_start = self.frames.len();
        self.cur_hist = vec![0; NBINS];
    }

    fn pack(&self, maxscl: [f64; 3], avg: f64, dist: [f64; 9], p9998: f64, p9999: f64, y100: f64) -> Values {
        let vals: Vec<u32> = if self.opts.percentiles == "plain" {
            dist.iter().map(|&v| to_meta(v)).collect()
        } else {
            vec![
                to_meta(dist[0]),
                to_meta(p9999),
                y100.clamp(0.0, 100.0).round_ties_even() as u32,
                to_meta(dist[3]),
                to_meta(dist[4]),
                to_meta(dist[5]),
                to_meta(dist[6]),
                to_meta(dist[7]),
                to_meta(p9998),
            ]
        };
        Values {
            lum: LuminanceParameters {
                average_rgb: to_meta(avg),
                luminance_distributions: LuminanceDistributions { distribution_index: DIST_INDEX.to_vec(), distribution_values: vals },
                max_scl: maxscl.iter().map(|&v| to_meta(v)).collect(),
            },
        }
    }

    pub fn finish(&mut self) {
        if !self.opts.per_frame {
            self.close_scene();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct JsonEntry<'a> {
    luminance_parameters: &'a LuminanceParameters,
    number_of_windows: u8,
    targeted_system_display_maximum_luminance: u32,
    scene_frame_index: usize,
    scene_id: usize,
    sequence_frame_index: usize,
}

#[derive(Serialize)]
struct JsonRoot<'a> {
    #[serde(rename = "JSONInfo")]
    info: JsonInfo,
    #[serde(rename = "SceneInfo")]
    scene_info: Vec<JsonEntry<'a>>,
    #[serde(rename = "SceneInfoSummary")]
    summary: JsonSummary,
    #[serde(rename = "ToolInfo")]
    tool: JsonTool,
}

#[derive(Serialize)]
struct JsonInfo {
    #[serde(rename = "HDR10plusProfile")]
    profile: &'static str,
    #[serde(rename = "Version")]
    version: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct JsonSummary {
    scene_first_frame_index: Vec<usize>,
    scene_frame_numbers: Vec<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct JsonTool {
    tool: &'static str,
    version: &'static str,
}

/// hdr10plus_tool / Samsung style JSON, one SceneInfo entry per frame.
pub fn build_json(scenes: &[Scene]) -> String {
    let mut scene_info = Vec::new();
    for (sid, s) in scenes.iter().enumerate() {
        for k in 0..s.len {
            scene_info.push(JsonEntry {
                luminance_parameters: &s.values.lum,
                number_of_windows: 1,
                targeted_system_display_maximum_luminance: 0,
                scene_frame_index: k,
                scene_id: sid,
                sequence_frame_index: s.first + k,
            });
        }
    }
    let root = JsonRoot {
        info: JsonInfo { profile: "A", version: "1.0" },
        scene_info,
        summary: JsonSummary {
            scene_first_frame_index: scenes.iter().map(|s| s.first).collect(),
            scene_frame_numbers: scenes.iter().map(|s| s.len).collect(),
        },
        tool: JsonTool { tool: "ffmpegnodes", version: env!("CARGO_PKG_VERSION") },
    };
    serde_json::to_string_pretty(&root).expect("serializable")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A flat frame: every pixel Y'=y, Cb=Cr=512 (neutral grey), 10-bit limited range.
    pub fn flat(w: usize, h: usize, y: u16) -> Vec<u8> {
        let mut v = Vec::with_capacity(w * h * 6);
        for plane in 0..3 {
            let s = if plane == 0 { y } else { 512 };
            for _ in 0..w * h {
                v.extend_from_slice(&s.to_le_bytes());
            }
        }
        v
    }

    #[test]
    fn pq_reference_points() {
        assert_eq!(pq_to_nits(0.0), 0.0);
        assert!((pq_to_nits(1.0) - 10000.0).abs() < 1e-6);
        // 100 nits ≈ PQ 0.508, 1000 nits ≈ 0.752
        assert!((pq_to_nits(0.5081) - 100.0).abs() < 0.5);
        assert!((pq_to_nits(0.7518) - 1000.0).abs() < 2.0);
        let l = lut();
        assert!(l.windows(2).all(|w| w[0] <= w[1]));
        assert!(l[nits100_bin()] <= 100.0 && l[nits100_bin() + 1] > 100.0);
    }

    #[test]
    fn meta_units_round_and_clamp() {
        assert_eq!(to_meta(100.0), 1000);
        assert_eq!(to_meta(0.25), 2); // ties to even like Python's round()
        assert_eq!(to_meta(20000.0), 100_000);
        assert_eq!(to_meta(-1.0), 0);
    }

    #[test]
    fn flat_frame_stats() {
        // Y' 940 = PQ 1.0 = 10000 nits; Y' 64 = black
        let f = analyse_frame(&flat(64, 36, 940), 64, 36);
        assert!((f.stats.maxscl[0] - 10000.0).abs() < 1e-6);
        assert!((f.stats.avg - 10000.0).abs() < 1e-6);
        assert_eq!(f.stats.y100, 0.0);
        let b = analyse_frame(&flat(64, 36, 64), 64, 36);
        assert_eq!(b.stats.maxscl, [0.0, 0.0, 0.0]);
        assert_eq!(b.stats.y100, 100.0);
        assert_eq!(b.hist[0], 64 * 36);
    }

    #[test]
    fn percentiles_follow_the_histogram() {
        // half black, half white rows
        let (w, h) = (64, 36);
        let mut buf = flat(w, h, 64);
        for i in 0..w * h / 2 {
            buf[i * 2..i * 2 + 2].copy_from_slice(&940u16.to_le_bytes());
        }
        let f = analyse_frame(&buf, w, h);
        assert_eq!(f.stats.p[0], 0.0); // 1 %
        assert_eq!(f.stats.p[4], 0.0); // 50 % is still black (first bin reaching it)
        assert!((f.stats.p[5] - 10000.0).abs() < 1e-6); // 75 %
        assert!((f.stats.y100 - 50.0).abs() < 1e-9);
    }

    fn feed(b: &mut SceneBuilder, y: u16, n: usize) {
        for _ in 0..n {
            b.add(analyse_frame(&flat(64, 36, y), 64, 36));
        }
    }

    #[test]
    fn scene_cuts() {
        let mut b = SceneBuilder::new(SceneOptions::default());
        feed(&mut b, 300, 20);
        feed(&mut b, 700, 5);
        feed(&mut b, 300, 10); // the 700 scene is shorter than min_scene_len: no cut
        b.finish();
        let lens: Vec<usize> = b.scenes.iter().map(|s| s.len).collect();
        assert_eq!(lens, vec![20, 15]);
        assert_eq!(b.scenes[1].first, 20);
    }

    #[test]
    fn per_frame_mode() {
        let mut b = SceneBuilder::new(SceneOptions { per_frame: true, ..Default::default() });
        feed(&mut b, 300, 5);
        b.finish();
        assert_eq!(b.scenes.len(), 5);
    }

    #[test]
    fn json_parses_with_hdr10plus_and_encodes() {
        let mut b = SceneBuilder::new(SceneOptions::default());
        feed(&mut b, 300, 10);
        feed(&mut b, 800, 10);
        b.finish();
        let json = build_json(&b.scenes);
        let root = hdr10plus::metadata_json::MetadataJsonRoot::parse(&json).unwrap();
        assert_eq!(root.scene_info.len(), 20);
        assert_eq!(root.scene_info_summary.scene_first_frame_index, vec![0, 10]);
        for e in &root.scene_info {
            let m = hdr10plus::metadata::Hdr10PlusMetadata::try_from(e).unwrap();
            m.validate().unwrap();
            hdr10plus::hevc::encode_hdr10plus_nal(&m, true).unwrap();
        }
    }
}
