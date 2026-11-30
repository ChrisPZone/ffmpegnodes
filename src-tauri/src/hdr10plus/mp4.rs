//! Rewrites the samples of a single-track MP4 (as written by `ffmpeg -map 0:v -c copy -f mp4`)
//! while keeping every timestamp: stts/ctts/edit lists stay untouched, only the sample sizes
//! (stsz) and chunk offsets (written as co64) change. The new file is ftyp + mdat + moov.
//!
//! Working in MP4 instead of a raw elementary stream matters: ffmpeg can not rebuild the
//! timestamps of a raw HEVC stream with B-frames when it remuxes it.

use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};

pub type Res<T> = Result<T, String>;

/// A parsed box. Containers on the path to the sample table are parsed; the rest is kept raw.
#[derive(Debug, Clone)]
pub enum MBox {
    Container { typ: [u8; 4], children: Vec<MBox> },
    Leaf { typ: [u8; 4], data: Vec<u8> },
}

const CONTAINERS: [&[u8; 4]; 5] = [b"moov", b"trak", b"mdia", b"minf", b"stbl"];

fn be32(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}
fn be64(b: &[u8]) -> u64 {
    u64::from_be_bytes(b[..8].try_into().unwrap())
}

/// Boxes in `data` (the payload of a container).
pub fn parse_boxes(mut data: &[u8]) -> Res<Vec<MBox>> {
    let mut out = Vec::new();
    while data.len() >= 8 {
        let mut size = be32(data) as u64;
        let typ: [u8; 4] = data[4..8].try_into().unwrap();
        let mut hdr = 8;
        if size == 1 {
            if data.len() < 16 {
                return Err("truncated box header".into());
            }
            size = be64(&data[8..]);
            hdr = 16;
        } else if size == 0 {
            size = data.len() as u64;
        }
        if size < hdr as u64 || size > data.len() as u64 {
            return Err(format!("bad size for box '{}'", String::from_utf8_lossy(&typ)));
        }
        let payload = &data[hdr..size as usize];
        out.push(if CONTAINERS.contains(&&typ) {
            MBox::Container { typ, children: parse_boxes(payload)? }
        } else {
            MBox::Leaf { typ, data: payload.to_vec() }
        });
        data = &data[size as usize..];
    }
    Ok(out)
}

pub fn write_box(b: &MBox, out: &mut Vec<u8>) {
    let start = out.len();
    out.extend_from_slice(&[0; 4]);
    match b {
        MBox::Container { typ, children } => {
            out.extend_from_slice(typ);
            for c in children {
                write_box(c, out);
            }
        }
        MBox::Leaf { typ, data } => {
            out.extend_from_slice(typ);
            out.extend_from_slice(data);
        }
    }
    let size = (out.len() - start) as u32;
    out[start..start + 4].copy_from_slice(&size.to_be_bytes());
}

impl MBox {
    pub fn typ(&self) -> &[u8; 4] {
        match self {
            MBox::Container { typ, .. } | MBox::Leaf { typ, .. } => typ,
        }
    }
    fn children(&self) -> &[MBox] {
        match self {
            MBox::Container { children, .. } => children,
            _ => &[],
        }
    }
    fn children_mut(&mut self) -> Option<&mut Vec<MBox>> {
        match self {
            MBox::Container { children, .. } => Some(children),
            _ => None,
        }
    }
    pub fn find(&self, path: &[&[u8; 4]]) -> Option<&MBox> {
        let Some((first, rest)) = path.split_first() else { return Some(self) };
        self.children().iter().find(|c| c.typ() == *first)?.find(rest)
    }
    fn leaf(&self, path: &[&[u8; 4]]) -> Option<&[u8]> {
        match self.find(path)? {
            MBox::Leaf { data, .. } => Some(data),
            _ => None,
        }
    }
}

/// What the rewrite needs from the moov box.
#[derive(Debug, Default, Clone)]
pub struct SampleTable {
    pub sizes: Vec<u32>,
    /// file offset of every sample, decode order
    pub offsets: Vec<u64>,
    /// samples per chunk, in chunk order
    pub chunk_samples: Vec<u32>,
    /// presentation time (stts + ctts) of every sample, decode order
    pub pts: Vec<i64>,
    /// raw stsd payload (sample entry with hvcC / av1C)
    pub stsd: Vec<u8>,
}

const STBL: [&[u8; 4]; 4] = [b"trak", b"mdia", b"minf", b"stbl"];

fn stbl_leaf<'a>(moov: &'a MBox, name: &[u8; 4]) -> Option<&'a [u8]> {
    let mut p = STBL.to_vec();
    p.push(name);
    moov.leaf(&p)
}

/// Full-box payload → (entry count, entries) after the 4-byte version/flags and `skip` extra bytes.
fn entries(d: &[u8], skip: usize, width: usize) -> Res<(&[u8], usize)> {
    let o = 4 + skip;
    if d.len() < o + 4 {
        return Err("truncated sample table".into());
    }
    let n = be32(&d[o..]) as usize;
    let body = &d[o + 4..];
    if body.len() < n * width {
        return Err("truncated sample table".into());
    }
    Ok((body, n))
}

pub fn sample_table(moov: &MBox) -> Res<SampleTable> {
    let traks = moov.children().iter().filter(|c| c.typ() == b"trak").count();
    if traks != 1 {
        return Err(format!("expected one track, found {traks}"));
    }
    let get = |n: &[u8; 4]| stbl_leaf(moov, n).ok_or_else(|| format!("no {} box", String::from_utf8_lossy(n)));

    // stsz: version/flags, sample_size, sample_count, [sizes]
    let stsz = get(b"stsz")?;
    if stsz.len() < 12 {
        return Err("truncated stsz".into());
    }
    let fixed = be32(&stsz[4..]);
    let count = be32(&stsz[8..]) as usize;
    let sizes: Vec<u32> = if fixed != 0 {
        vec![fixed; count]
    } else {
        if stsz.len() < 12 + count * 4 {
            return Err("truncated stsz".into());
        }
        stsz[12..12 + count * 4].chunks_exact(4).map(be32).collect()
    };

    let chunk_offsets: Vec<u64> = if let Some(d) = stbl_leaf(moov, b"co64") {
        let (b, n) = entries(d, 0, 8)?;
        b[..n * 8].chunks_exact(8).map(be64).collect()
    } else {
        let (b, n) = entries(get(b"stco")?, 0, 4)?;
        b[..n * 4].chunks_exact(4).map(|c| be32(c) as u64).collect()
    };

    // stsc runs: (first_chunk 1-based, samples_per_chunk, description index)
    let (b, n) = entries(get(b"stsc")?, 0, 12)?;
    let runs: Vec<(usize, u32)> = b[..n * 12].chunks_exact(12).map(|c| (be32(c) as usize, be32(&c[4..]))).collect();
    let mut chunk_samples = Vec::with_capacity(chunk_offsets.len());
    for ci in 1..=chunk_offsets.len() {
        let spc = runs.iter().rev().find(|r| r.0 <= ci).map(|r| r.1).ok_or("bad stsc")?;
        chunk_samples.push(spc);
    }
    let mut offsets = Vec::with_capacity(count);
    for (ci, &spc) in chunk_samples.iter().enumerate() {
        let mut o = chunk_offsets[ci];
        for _ in 0..spc {
            let k = offsets.len();
            if k >= count {
                return Err("stsc lists more samples than stsz".into());
            }
            offsets.push(o);
            o += sizes[k] as u64;
        }
    }
    if offsets.len() != count {
        return Err(format!("chunks hold {} samples, stsz {count}", offsets.len()));
    }

    // decode times from stts, then composition offsets from ctts
    let (b, n) = entries(get(b"stts")?, 0, 8)?;
    let mut pts = Vec::with_capacity(count);
    let mut t: i64 = 0;
    for c in b[..n * 8].chunks_exact(8) {
        for _ in 0..be32(c) {
            pts.push(t);
            t += be32(&c[4..]) as i64;
        }
    }
    pts.resize(count, t);
    if let Some(d) = stbl_leaf(moov, b"ctts") {
        let (b, n) = entries(d, 0, 8)?;
        let mut k = 0;
        for c in b[..n * 8].chunks_exact(8) {
            let off = be32(&c[4..]) as i32 as i64; // v0 offsets are < 2^31 in practice
            for _ in 0..be32(c) {
                if k < count {
                    pts[k] += off;
                }
                k += 1;
            }
        }
    }
    let stsd = get(b"stsd")?.to_vec();
    Ok(SampleTable { sizes, offsets, chunk_samples, pts, stsd })
}

/// Display rank of every sample (decode order index → presentation index).
pub fn display_order(pts: &[i64]) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..pts.len()).collect();
    idx.sort_by_key(|&i| (pts[i], i));
    let mut rank = vec![0; pts.len()];
    for (r, &i) in idx.iter().enumerate() {
        rank[i] = r;
    }
    rank
}

/// Top-level boxes of a file: (type, payload offset, payload size).
fn top_level(f: &mut File) -> Res<Vec<([u8; 4], u64, u64)>> {
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let mut pos = 0;
    let mut out = Vec::new();
    while pos + 8 <= len {
        f.seek(SeekFrom::Start(pos)).map_err(|e| e.to_string())?;
        let mut h = [0u8; 16];
        f.read_exact(&mut h[..8]).map_err(|e| e.to_string())?;
        let mut size = be32(&h) as u64;
        let typ: [u8; 4] = h[4..8].try_into().unwrap();
        let mut hdr = 8;
        if size == 1 {
            f.read_exact(&mut h[8..]).map_err(|e| e.to_string())?;
            size = be64(&h[8..]);
            hdr = 16;
        } else if size == 0 {
            size = len - pos;
        }
        if size < hdr || pos + size > len {
            return Err(format!("bad size for box '{}'", String::from_utf8_lossy(&typ)));
        }
        out.push((typ, pos + hdr, size - hdr));
        pos += size;
    }
    Ok(out)
}

pub struct Mp4In {
    file: File,
    pub ftyp: Vec<u8>,
    pub moov: MBox,
    pub table: SampleTable,
}

pub fn open(path: &str) -> Res<Mp4In> {
    let mut file = File::open(path).map_err(|e| format!("Could not open {path}: {e}"))?;
    let boxes = top_level(&mut file)?;
    let read = |f: &mut File, off: u64, size: u64| -> Res<Vec<u8>> {
        let mut v = vec![0; size as usize];
        f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
        f.read_exact(&mut v).map_err(|e| e.to_string())?;
        Ok(v)
    };
    let (_, o, s) = *boxes.iter().find(|b| &b.0 == b"ftyp").ok_or("not an MP4 file (no ftyp)")?;
    let ftyp = read(&mut file, o, s)?;
    let (_, o, s) = *boxes.iter().find(|b| &b.0 == b"moov").ok_or("no moov box")?;
    let moov = MBox::Container { typ: *b"moov", children: parse_boxes(&read(&mut file, o, s)?)? };
    let table = sample_table(&moov)?;
    Ok(Mp4In { file, ftyp, moov, table })
}

/// Replaces the leaf `name` in the sample table (or appends it), and removes `drop`.
fn set_stbl_leaf(moov: &mut MBox, name: &[u8; 4], data: Vec<u8>, drop: &[u8; 4]) -> Res<()> {
    let mut node = moov;
    for p in STBL {
        let ch = node.children_mut().ok_or("bad moov")?;
        node = ch.iter_mut().find(|c| c.typ() == p).ok_or("no sample table")?;
    }
    let ch = node.children_mut().ok_or("bad stbl")?;
    ch.retain(|c| c.typ() != drop);
    match ch.iter_mut().find(|c| c.typ() == name) {
        Some(b) => *b = MBox::Leaf { typ: *name, data },
        None => ch.push(MBox::Leaf { typ: *name, data }),
    }
    Ok(())
}

/// Writes `out` with every sample passed through `edit(decode_index, sample)`.
/// `progress(done, total)` is called now and then; returning false stops (cancel).
pub fn rewrite(
    mut input: Mp4In,
    out: &str,
    mut edit: impl FnMut(usize, &[u8]) -> Res<Vec<u8>>,
    mut progress: impl FnMut(usize, usize) -> bool,
) -> Res<()> {
    let t = &input.table;
    let total = t.sizes.len();
    let f = File::create(out).map_err(|e| format!("Could not create {out}: {e}"))?;
    let mut w = BufWriter::with_capacity(1 << 20, f);
    let werr = |e: std::io::Error| e.to_string();

    let mut ftyp = Vec::new();
    write_box(&MBox::Leaf { typ: *b"ftyp", data: input.ftyp.clone() }, &mut ftyp);
    w.write_all(&ftyp).map_err(werr)?;
    let mdat_start = ftyp.len() as u64;
    // 64-bit mdat header, size filled in at the end
    w.write_all(&1u32.to_be_bytes()).map_err(werr)?;
    w.write_all(b"mdat").map_err(werr)?;
    w.write_all(&0u64.to_be_bytes()).map_err(werr)?;
    let mut pos = mdat_start + 16;

    let mut reader = BufReader::with_capacity(1 << 20, &mut input.file);
    let mut rpos: Option<u64> = None;
    let mut new_sizes = Vec::with_capacity(total);
    let mut new_chunk_offsets = Vec::with_capacity(t.chunk_samples.len());
    let mut buf = Vec::new();
    let mut k = 0;
    for &spc in &t.chunk_samples {
        new_chunk_offsets.push(pos);
        for _ in 0..spc {
            let (off, size) = (t.offsets[k], t.sizes[k] as usize);
            if rpos != Some(off) {
                reader.seek(SeekFrom::Start(off)).map_err(werr)?;
            }
            buf.resize(size, 0);
            reader.read_exact(&mut buf).map_err(|e| format!("reading sample {k}: {e}"))?;
            rpos = Some(off + size as u64);
            let s = edit(k, &buf)?;
            w.write_all(&s).map_err(werr)?;
            pos += s.len() as u64;
            new_sizes.push(s.len() as u32);
            k += 1;
            if k % 256 == 0 && !progress(k, total) {
                return Err("cancelled".into());
            }
        }
    }
    progress(total, total);

    let mut stsz = vec![0u8; 12];
    stsz[8..12].copy_from_slice(&(total as u32).to_be_bytes());
    for s in &new_sizes {
        stsz.extend_from_slice(&s.to_be_bytes());
    }
    let mut co64 = vec![0u8; 8];
    co64[4..8].copy_from_slice(&(new_chunk_offsets.len() as u32).to_be_bytes());
    for o in &new_chunk_offsets {
        co64.extend_from_slice(&o.to_be_bytes());
    }
    let mut moov = input.moov.clone();
    set_stbl_leaf(&mut moov, b"stsz", stsz, b"stz2")?;
    set_stbl_leaf(&mut moov, b"co64", co64, b"stco")?;
    let mut mb = Vec::new();
    write_box(&moov, &mut mb);
    w.write_all(&mb).map_err(werr)?;
    let mut f = w.into_inner().map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(mdat_start + 8)).map_err(werr)?;
    f.write_all(&(pos - mdat_start).to_be_bytes()).map_err(werr)?;
    f.flush().map_err(werr)?;
    Ok(())
}

/// The payload of the first box `name` found anywhere inside `data` (e.g. hvcC in stsd).
pub fn find_nested(data: &[u8], name: &[u8; 4]) -> Option<Vec<u8>> {
    let i = data.windows(4).position(|w| w == name)?;
    if i < 4 {
        return None;
    }
    let size = be32(&data[i - 4..]) as usize;
    let start = i + 4;
    let end = (i - 4).checked_add(size)?;
    (size >= 8 && end <= data.len()).then(|| data[start..end].to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaf(typ: &[u8; 4], data: Vec<u8>) -> MBox {
        MBox::Leaf { typ: *typ, data }
    }
    fn full(entries: &[&[u32]]) -> Vec<u8> {
        let mut v = vec![0u8; 4];
        v.extend_from_slice(&(entries.len() as u32).to_be_bytes());
        for e in entries {
            for x in *e {
                v.extend_from_slice(&x.to_be_bytes());
            }
        }
        v
    }

    /// A 1-track MP4 with 4 samples in 2 chunks; B-frame like ctts.
    fn sample_mp4(path: &str) {
        let samples: [&[u8]; 4] = [b"AAAA", b"BB", b"CCC", b"D"];
        let mut mdat = Vec::new();
        for s in samples {
            mdat.extend_from_slice(s);
        }
        let ftyp = {
            let mut v = Vec::new();
            write_box(&leaf(b"ftyp", b"isom\0\0\x02\0isom".to_vec()), &mut v);
            v
        };
        let mdat_off = ftyp.len() as u32 + 8;
        let mut stsz = vec![0u8; 8];
        stsz.extend_from_slice(&4u32.to_be_bytes());
        for s in samples {
            stsz.extend_from_slice(&(s.len() as u32).to_be_bytes());
        }
        let stbl = MBox::Container {
            typ: *b"stbl",
            children: vec![
                leaf(b"stsd", b"\0\0\0\0\0\0\0\x01".to_vec()),
                leaf(b"stts", full(&[&[4, 10]])),
                leaf(b"ctts", full(&[&[1, 10], &[1, 30], &[2, 0]])),
                leaf(b"stsc", full(&[&[1, 2, 1]])),
                leaf(b"stsz", stsz),
                leaf(b"stco", full(&[&[mdat_off], &[mdat_off + 6]])),
            ],
        };
        let moov = MBox::Container {
            typ: *b"moov",
            children: vec![MBox::Container {
                typ: *b"trak",
                children: vec![MBox::Container {
                    typ: *b"mdia",
                    children: vec![MBox::Container { typ: *b"minf", children: vec![stbl] }],
                }],
            }],
        };
        let mut f = ftyp;
        write_box(&leaf(b"mdat", mdat), &mut f);
        write_box(&moov, &mut f);
        std::fs::write(path, f).unwrap();
    }

    #[test]
    fn reads_table_and_rewrites_samples() {
        let dir = std::env::temp_dir().join(format!("ffng-mp4-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.mp4"), dir.join("b.mp4"));
        sample_mp4(a.to_str().unwrap());
        let m = open(a.to_str().unwrap()).unwrap();
        assert_eq!(m.table.sizes, vec![4, 2, 3, 1]);
        assert_eq!(m.table.chunk_samples, vec![2, 2]);
        // dts 0,10,20,30 + ctts 10,30,0,0 → pts 10,40,20,30
        assert_eq!(m.table.pts, vec![10, 40, 20, 30]);
        assert_eq!(display_order(&m.table.pts), vec![0, 3, 1, 2]);

        rewrite(m, b.to_str().unwrap(), |k, s| Ok([vec![b'0' + k as u8], s.to_vec()].concat()), |_, _| true).unwrap();
        let m2 = open(b.to_str().unwrap()).unwrap();
        assert_eq!(m2.table.sizes, vec![5, 3, 4, 2]);
        assert_eq!(m2.table.pts, vec![10, 40, 20, 30]);
        let raw = std::fs::read(&b).unwrap();
        let o = m2.table.offsets.iter().map(|&o| o as usize);
        let got: Vec<&[u8]> = o.zip(m2.table.sizes.iter()).map(|(o, &s)| &raw[o..o + s as usize]).collect();
        assert_eq!(got, vec![&b"0AAAA"[..], b"1BB", b"2CCC", b"3D"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn finds_nested_config() {
        let mut v = b"xxxxxxxx".to_vec();
        write_box(&leaf(b"hvcC", vec![1, 2, 3]), &mut v);
        assert_eq!(find_nested(&v, b"hvcC"), Some(vec![1, 2, 3]));
        assert_eq!(find_nested(&v, b"av1C"), None);
    }
}
