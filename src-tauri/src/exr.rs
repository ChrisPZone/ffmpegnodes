//! EXR headers: the channel names of each part, so the Inspector can offer the layers that
//! ffmpeg's `-layer` option reads. ffprobe does not list them. Only the header is read.

use std::fs::File;
use std::io::Read;

use serde::Serialize;

/// Headers larger than this are not EXR files we can help with.
const MAX_HEADER: u64 = 16 * 1024 * 1024;
const MAGIC: [u8; 4] = [0x76, 0x2f, 0x31, 0x01];
const MULTI_PART: u32 = 0x1000;

#[derive(Serialize, Debug, PartialEq)]
pub struct ExrPart {
    pub name: Option<String>,
    pub channels: Vec<String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ExrHeader {
    pub parts: Vec<ExrPart>,
}

#[derive(Debug, PartialEq)]
pub enum ParseError {
    /// More bytes are needed.
    Incomplete,
    Invalid(String),
}

struct Reader<'a> {
    b: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], ParseError> {
        let end = self.pos.checked_add(n).ok_or(ParseError::Incomplete)?;
        let s = self.b.get(self.pos..end).ok_or(ParseError::Incomplete)?;
        self.pos = end;
        Ok(s)
    }
    fn peek(&self) -> Result<u8, ParseError> {
        self.b.get(self.pos).copied().ok_or(ParseError::Incomplete)
    }
    fn u32(&mut self) -> Result<u32, ParseError> {
        let s = self.take(4)?;
        Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    /// A null-terminated string.
    fn cstr(&mut self) -> Result<String, ParseError> {
        let rest = self.b.get(self.pos..).unwrap_or_default();
        let len = rest.iter().position(|&c| c == 0).ok_or(ParseError::Incomplete)?;
        let s = String::from_utf8_lossy(&rest[..len]).into_owned();
        self.pos += len + 1;
        Ok(s)
    }
}

/// Channel names from a `chlist` attribute value.
fn channel_list(v: &[u8]) -> Result<Vec<String>, ParseError> {
    let bad = || ParseError::Invalid("Bad channel list.".into());
    let mut r = Reader { b: v, pos: 0 };
    let mut names = Vec::new();
    loop {
        let name = r.cstr().map_err(|_| bad())?;
        if name.is_empty() {
            return Ok(names);
        }
        r.take(16).map_err(|_| bad())?; // pixel type, pLinear + reserved, x/y sampling
        names.push(name);
    }
}

/// Parses the header(s) at the start of an EXR file.
pub fn parse_header(b: &[u8]) -> Result<ExrHeader, ParseError> {
    let mut r = Reader { b, pos: 0 };
    if r.take(4)? != MAGIC {
        return Err(ParseError::Invalid("Not an EXR file.".into()));
    }
    let version = r.u32()?;
    let multi = version & MULTI_PART != 0;
    let mut parts = Vec::new();
    loop {
        let mut part = ExrPart { name: None, channels: Vec::new() };
        loop {
            let name = r.cstr()?;
            if name.is_empty() {
                break;
            }
            let typ = r.cstr()?;
            let size = r.u32()? as usize;
            let value = r.take(size)?;
            match (name.as_str(), typ.as_str()) {
                ("channels", "chlist") => part.channels = channel_list(value)?,
                ("name", "string") => part.name = Some(String::from_utf8_lossy(value).into_owned()),
                _ => {}
            }
        }
        parts.push(part);
        // single part: one header; multi-part: headers until an empty one
        if !multi || r.peek()? == 0 {
            break;
        }
    }
    Ok(ExrHeader { parts })
}

/// Reads as much of the file as the header needs.
pub fn read_header(path: &str) -> Result<ExrHeader, String> {
    let mut f = File::open(path).map_err(|e| format!("Could not open {path}: {e}"))?;
    let mut buf = Vec::new();
    let mut want: u64 = 64 * 1024;
    loop {
        let have = buf.len() as u64;
        let n = (&mut f).take(want - have).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        match parse_header(&buf) {
            Ok(h) => return Ok(h),
            Err(ParseError::Invalid(e)) => return Err(e),
            Err(ParseError::Incomplete) if n == 0 || (buf.len() as u64) < want => return Err("The EXR header is cut off.".into()),
            Err(ParseError::Incomplete) if want >= MAX_HEADER => return Err("The EXR header is too large.".into()),
            Err(ParseError::Incomplete) => want = (want * 4).min(MAX_HEADER),
        }
    }
}

#[tauri::command]
pub async fn exr_channels(path: String) -> Result<ExrHeader, String> {
    tauri::async_runtime::spawn_blocking(move || read_header(&path)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attr(name: &str, typ: &str, v: &[u8]) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend(name.as_bytes());
        b.push(0);
        b.extend(typ.as_bytes());
        b.push(0);
        b.extend((v.len() as u32).to_le_bytes());
        b.extend(v);
        b
    }

    fn chlist(names: &[&str]) -> Vec<u8> {
        let mut b = Vec::new();
        for n in names {
            b.extend(n.as_bytes());
            b.push(0);
            b.extend(2u32.to_le_bytes()); // float
            b.extend([0, 0, 0, 0]);
            b.extend(1u32.to_le_bytes());
            b.extend(1u32.to_le_bytes());
        }
        b.push(0);
        b
    }

    fn header(names: &[&str], name: Option<&str>) -> Vec<u8> {
        let mut b = attr("channels", "chlist", &chlist(names));
        b.extend(attr("compression", "compression", &[0]));
        if let Some(n) = name {
            b.extend(attr("name", "string", n.as_bytes()));
        }
        b.push(0);
        b
    }

    fn file(version: u32, headers: &[Vec<u8>]) -> Vec<u8> {
        let mut b = MAGIC.to_vec();
        b.extend(version.to_le_bytes());
        for h in headers {
            b.extend(h);
        }
        if version & MULTI_PART != 0 {
            b.push(0);
        }
        b.extend([0xAB; 32]); // offset table, not read
        b
    }

    fn part(name: Option<&str>, channels: &[&str]) -> ExrPart {
        ExrPart { name: name.map(String::from), channels: channels.iter().map(|s| s.to_string()).collect() }
    }

    #[test]
    fn reads_single_part_channels() {
        let b = file(2, &[header(&["A", "B", "G", "R", "diffuse.R"], None)]);
        assert_eq!(parse_header(&b).unwrap(), ExrHeader { parts: vec![part(None, &["A", "B", "G", "R", "diffuse.R"])] });
    }

    #[test]
    fn reads_every_part_of_a_multi_part_file() {
        let b = file(2 | MULTI_PART, &[header(&["B", "G", "R"], Some("beauty")), header(&["Z"], Some("depth"))]);
        assert_eq!(parse_header(&b).unwrap().parts, vec![part(Some("beauty"), &["B", "G", "R"]), part(Some("depth"), &["Z"])]);
    }

    #[test]
    fn needs_the_whole_header() {
        let b = file(2, &[header(&["R"], None)]);
        assert_eq!(parse_header(&b[..20]), Err(ParseError::Incomplete));
        assert!(matches!(parse_header(b"\x89PNG\r\n\x1a\n"), Err(ParseError::Invalid(_))));
    }

    /// A real EXR (opt-in): EXR_SAMPLE=path/to/file.exr cargo test exr -- --nocapture
    #[test]
    fn reads_a_sample_file() {
        let Ok(path) = std::env::var("EXR_SAMPLE") else { return };
        let h = read_header(&path).unwrap();
        for p in &h.parts {
            println!("{:?}: {}", p.name, p.channels.join(" "));
        }
        assert!(!h.parts.is_empty());
    }

    #[test]
    fn reads_a_file_from_disk() {
        let dir = std::env::temp_dir().join(format!("ffmpegnodes-exr-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.exr");
        // a header longer than the first read
        let names: Vec<String> = (0..5000).map(|i| format!("layer{i}.R")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        std::fs::write(&p, file(2, &[header(&refs, None)])).unwrap();
        let h = read_header(p.to_str().unwrap()).unwrap();
        assert_eq!(h.parts[0].channels.len(), 5000);
        std::fs::write(&p, &file(2, &[header(&refs, None)])[..100]).unwrap();
        assert_eq!(read_header(p.to_str().unwrap()).unwrap_err(), "The EXR header is cut off.");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
