//! Minimal YUV4MPEG2 reader for ffmpeg's `-f yuv4mpegpipe -pix_fmt yuv444p10le -strict -1`.
//! The stream header carries the frame size, so callers need not know it in advance.

use std::io::BufRead;

pub struct Y4mReader<R: BufRead> {
    r: R,
    pub width: usize,
    pub height: usize,
    /// 4:2:0 instead of 4:4:4 chroma
    pub subsampled: bool,
}

impl<R: BufRead> Y4mReader<R> {
    /// Reads the stream header. Only 10-bit 4:4:4 (`C444p10`) and 4:2:0 (`C420p10`) are accepted.
    pub fn new(mut r: R) -> Result<Self, String> {
        let line = read_line(&mut r)?.ok_or("no frames: ffmpeg wrote nothing")?;
        let mut parts = line.split(' ');
        if parts.next() != Some("YUV4MPEG2") {
            return Err("not a YUV4MPEG2 stream".into());
        }
        let (mut width, mut height, mut colour) = (0, 0, String::new());
        for p in parts {
            match p.split_at(1) {
                ("W", v) => width = v.parse().map_err(|_| format!("bad width {v}"))?,
                ("H", v) => height = v.parse().map_err(|_| format!("bad height {v}"))?,
                ("C", v) => colour = v.to_string(),
                _ => {}
            }
        }
        if width == 0 || height == 0 {
            return Err("YUV4MPEG2 header has no frame size".into());
        }
        let subsampled = match colour.as_str() {
            "444p10" => false,
            "420p10" => true,
            _ => return Err(format!("expected 10-bit frames, got '{colour}'")),
        };
        Ok(Y4mReader { r, width, height, subsampled })
    }

    pub fn frame_bytes(&self) -> usize {
        let luma = self.width * self.height;
        let chroma = if self.subsampled { self.width.div_ceil(2) * self.height.div_ceil(2) } else { luma };
        (luma + 2 * chroma) * 2
    }

    /// Next frame into `buf` (resized to frame_bytes). Ok(false) at the end of the stream.
    pub fn next_frame(&mut self, buf: &mut Vec<u8>) -> Result<bool, String> {
        let Some(line) = read_line(&mut self.r)? else { return Ok(false) };
        if !line.starts_with("FRAME") {
            return Err(format!("expected FRAME, got '{}'", line.chars().take(20).collect::<String>()));
        }
        buf.resize(self.frame_bytes(), 0);
        match self.r.read_exact(buf) {
            Ok(()) => Ok(true),
            // a truncated last frame (ffmpeg killed): treat as the end
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// One header line without the newline; None at a clean end of stream.
fn read_line<R: BufRead>(r: &mut R) -> Result<Option<String>, String> {
    let mut v = Vec::new();
    let n = r.read_until(b'\n', &mut v).map_err(|e| e.to_string())?;
    if n == 0 {
        return Ok(None);
    }
    if v.last() == Some(&b'\n') {
        v.pop();
    }
    if v.len() > 4096 {
        return Err("YUV4MPEG2 header line too long".into());
    }
    Ok(Some(String::from_utf8_lossy(&v).into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_frames() {
        let mut s = b"YUV4MPEG2 W4 H2 F25:1 Ip A1:1 C444p10 XYSCSS=444P10\n".to_vec();
        for k in 0..2u8 {
            s.extend_from_slice(b"FRAME\n");
            s.extend(std::iter::repeat_n(k, 4 * 2 * 6));
        }
        let mut r = Y4mReader::new(&s[..]).unwrap();
        assert_eq!((r.width, r.height), (4, 2));
        let mut buf = Vec::new();
        assert!(r.next_frame(&mut buf).unwrap());
        assert_eq!(buf, vec![0; 48]);
        assert!(r.next_frame(&mut buf).unwrap());
        assert_eq!(buf[0], 1);
        assert!(!r.next_frame(&mut buf).unwrap());
    }

    #[test]
    fn frame_size_of_420() {
        let r = Y4mReader::new(&b"YUV4MPEG2 W5 H3 C420p10\n"[..]).unwrap();
        assert_eq!(r.frame_bytes(), (15 + 2 * 3 * 2) * 2);
    }

    #[test]
    fn rejects_8_bit() {
        assert!(Y4mReader::new(&b"YUV4MPEG2 W4 H2 C420jpeg\n"[..]).is_err());
    }
}
