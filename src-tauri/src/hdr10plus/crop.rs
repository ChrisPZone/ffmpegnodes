//! Black bars on all four sides, so they don't pull the HDR10+ statistics down.
//! A row/column is picture when more than 5 % of its pixels are above black; dark frames
//! (fades, night) are skipped; the smallest bars over all usable sample frames win, so the
//! crop never cuts into the picture.

use serde::Serialize;

const CONTENT_FRAC: f64 = 0.05;
/// 10-bit luma (~30/255 above limited-range black): darker pictures are not trusted.
const DARK_MEAN: f64 = 167.0;
pub const MIN_GOOD: usize = 3;

/// Bars (top, bottom, left, right) of one frame's 10-bit luma plane, or None if unusable.
pub fn frame_bars(y: &[u16], w: usize, h: usize, black_level: f64) -> Option<(usize, usize, usize, usize)> {
    let thr = 64.0 + black_level;
    let bright = |v: u16| v as f64 > thr;
    let rows: Vec<usize> = (0..h)
        .filter(|&r| y[r * w..(r + 1) * w].iter().filter(|&&v| bright(v)).count() as f64 / w as f64 > CONTENT_FRAC)
        .collect();
    let cols: Vec<usize> =
        (0..w).filter(|&c| (0..h).filter(|&r| bright(y[r * w + c])).count() as f64 / h as f64 > CONTENT_FRAC).collect();
    let (&r0, &r1) = (rows.first()?, rows.last()?);
    let (&c0, &c1) = (cols.first()?, cols.last()?);
    let (top, bottom, left, right) = (r0, h - 1 - r1, c0, w - 1 - c1);
    if (h - top - bottom) as f64 * 5.0 < h as f64 || (w - left - right) as f64 * 5.0 < w as f64 {
        return None;
    }
    let mut sum = 0.0;
    for r in top..h - bottom {
        sum += y[r * w + left..r * w + w - right].iter().map(|&v| v as f64).sum::<f64>();
    }
    let mean = sum / ((h - top - bottom) * (w - left - right)) as f64;
    if mean < DARK_MEAN {
        return None;
    }
    Some((top, bottom, left, right))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Crop {
    pub w: usize,
    pub h: usize,
    pub x: usize,
    pub y: usize,
}

/// Combines the per-frame bars. None = no (plausible) bars.
pub fn combine(bars: &[(usize, usize, usize, usize)], w: usize, h: usize) -> Option<Crop> {
    let t = bars.iter().map(|b| b.0).min()?;
    let b = bars.iter().map(|b| b.1).min()?;
    let l = bars.iter().map(|b| b.2).min()?;
    let r = bars.iter().map(|b| b.3).min()?;
    // round inwards to even values
    let top = t + t % 2;
    let left = l + l % 2;
    let bottom = (h - b) - (h - b) % 2;
    let right = (w - r) - (w - r) % 2;
    let (cw, ch) = (right.saturating_sub(left), bottom.saturating_sub(top));
    if ((cw * ch) as f64) < 0.4 * (w * h) as f64 {
        return None;
    }
    if cw + 4 >= w && ch + 4 >= h {
        return None;
    }
    Some(Crop { w: cw, h: ch, x: left, y: top })
}

/// The luma plane of a yuv444p10le frame.
pub fn luma(buf: &[u8], w: usize, h: usize) -> Vec<u16> {
    buf[..w * h * 2].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(w: usize, h: usize, t: usize, b: usize, l: usize, r: usize, pic: u16) -> Vec<u16> {
        let mut v = vec![64u16; w * h];
        for row in t..h - b {
            for col in l..w - r {
                v[row * w + col] = pic;
            }
        }
        v
    }

    #[test]
    fn finds_bars_on_all_sides() {
        let f = frame(200, 100, 12, 13, 20, 21, 500);
        assert_eq!(frame_bars(&f, 200, 100, 10.0), Some((12, 13, 20, 21)));
        assert_eq!(frame_bars(&frame(200, 100, 0, 0, 0, 0, 500), 200, 100, 10.0), Some((0, 0, 0, 0)));
    }

    #[test]
    fn skips_dark_and_black_frames() {
        assert_eq!(frame_bars(&frame(200, 100, 12, 12, 0, 0, 120), 200, 100, 10.0), None);
        assert_eq!(frame_bars(&vec![64; 200 * 100], 200, 100, 10.0), None);
    }

    #[test]
    fn combines_to_the_smallest_even_bars() {
        let c = combine(&[(13, 12, 0, 0), (11, 15, 0, 0)], 200, 100).unwrap();
        assert_eq!(c, Crop { w: 200, h: 76, x: 0, y: 12 });
        // nothing to crop
        assert_eq!(combine(&[(1, 1, 0, 0)], 200, 100), None);
        // implausibly small picture
        assert_eq!(combine(&[(30, 40, 0, 0)], 200, 100), None);
    }
}
