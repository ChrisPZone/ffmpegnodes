//! Puts HDR10+ metadata into the samples of an MP4 video track.
//! HEVC: a prefix SEI NAL (from the `hdr10plus` crate) before the first slice of each picture.
//! AV1: a metadata OBU (ITU-T T.35) before the first frame OBU of each temporal unit.
//! HDR10+ messages already in the stream are removed, so re-running replaces them.
//! The metadata of frame N (presentation order) goes to the sample shown N-th.

use hdr10plus::metadata::{Hdr10PlusMetadata, Hdr10PlusMetadataEncOpts};
use hdr10plus::metadata_json::MetadataJsonRoot;

use super::mp4::{self, Res};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Codec {
    /// NAL length field size in bytes (from hvcC)
    Hevc { nal_len: usize },
    Av1,
}

/// ITU-T T.35 header of HDR10+: country 0xB5, provider 0x003C, oriented code 0x0001, application 4.
const T35_HDR10PLUS: [u8; 6] = [0xB5, 0x00, 0x3C, 0x00, 0x01, 0x04];

pub fn codec_of(stsd: &[u8]) -> Res<Codec> {
    if let Some(c) = mp4::find_nested(stsd, b"hvcC") {
        if c.len() < 23 {
            return Err("hvcC box is too short".into());
        }
        return Ok(Codec::Hevc { nal_len: (c[21] & 3) as usize + 1 });
    }
    if mp4::find_nested(stsd, b"av1C").is_some() {
        return Ok(Codec::Av1);
    }
    Err("HDR10+ needs an HEVC or AV1 video stream.".into())
}

fn read_len(b: &[u8], n: usize) -> usize {
    b[..n].iter().fold(0, |a, &x| (a << 8) | x as usize)
}

/// Prefix SEI whose first message is HDR10+ (user_data_registered_itu_t_t35).
fn is_hdr10plus_sei(nal: &[u8]) -> bool {
    if nal.len() < 2 || (nal[0] >> 1) & 0x3f != 39 {
        return false;
    }
    let mut i = 2;
    let mut ptype = 0usize;
    while i < nal.len() && nal[i] == 0xFF {
        ptype += 255;
        i += 1;
    }
    if i >= nal.len() {
        return false;
    }
    ptype += nal[i] as usize;
    i += 1;
    while i < nal.len() && nal[i] == 0xFF {
        i += 1;
    }
    i += 1; // last payload size byte
    ptype == 4 && nal.len() >= i + T35_HDR10PLUS.len() && nal[i..i + T35_HDR10PLUS.len()] == T35_HDR10PLUS
}

/// One HEVC sample (length-prefixed NALs) with `sei` (a NAL without start code) inserted.
pub fn hevc_sample(sample: &[u8], nal_len: usize, sei: &[u8]) -> Res<Vec<u8>> {
    let mut out = Vec::with_capacity(sample.len() + sei.len() + nal_len);
    let mut i = 0;
    let mut inserted = false;
    while i < sample.len() {
        if i + nal_len > sample.len() {
            return Err("truncated NAL length".into());
        }
        let n = read_len(&sample[i..], nal_len);
        let start = i + nal_len;
        let end = start + n;
        if end > sample.len() || n == 0 {
            return Err("bad NAL length".into());
        }
        let nal = &sample[start..end];
        let typ = (nal[0] >> 1) & 0x3f;
        if !inserted && typ < 32 {
            write_len(&mut out, sei.len(), nal_len)?;
            out.extend_from_slice(sei);
            inserted = true;
        }
        if !is_hdr10plus_sei(nal) {
            out.extend_from_slice(&sample[i..end]);
        }
        i = end;
    }
    if !inserted {
        return Err("a sample has no picture data".into());
    }
    Ok(out)
}

fn write_len(out: &mut Vec<u8>, n: usize, width: usize) -> Res<()> {
    if width < 4 && n >= 1 << (8 * width) {
        return Err("SEI too large for the NAL length field".into());
    }
    for k in (0..width).rev() {
        out.push((n >> (8 * k)) as u8);
    }
    Ok(())
}

pub fn leb128(mut v: usize, out: &mut Vec<u8>) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
}

fn read_leb128(b: &[u8]) -> Res<(usize, usize)> {
    let mut v = 0usize;
    for (i, &x) in b.iter().enumerate().take(8) {
        v |= ((x & 0x7f) as usize) << (7 * i);
        if x & 0x80 == 0 {
            return Ok((v, i + 1));
        }
    }
    Err("bad leb128".into())
}

/// OBU_METADATA (type 5) carrying METADATA_TYPE_ITUT_T35 (4); `t35` starts with the country code.
pub fn av1_metadata_obu(t35: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(t35.len() + 2);
    leb128(4, &mut payload);
    payload.extend_from_slice(t35);
    payload.push(0x80); // trailing bits
    let mut obu = vec![(5 << 3) | 0x02];
    leb128(payload.len(), &mut obu);
    obu.extend_from_slice(&payload);
    obu
}

/// One AV1 sample (a temporal unit of OBUs) with `meta` inserted before the first frame data.
pub fn av1_sample(sample: &[u8], meta: &[u8]) -> Res<Vec<u8>> {
    let mut out = Vec::with_capacity(sample.len() + meta.len());
    let mut i = 0;
    let mut inserted = false;
    while i < sample.len() {
        let h = sample[i];
        let typ = (h >> 3) & 0x0f;
        let ext = h & 0x04 != 0;
        let has_size = h & 0x02 != 0;
        let mut p = i + 1 + ext as usize;
        let size = if has_size {
            let (v, n) = read_leb128(sample.get(p..).ok_or("truncated OBU")?)?;
            p += n;
            v
        } else {
            sample.len() - p
        };
        let end = p + size;
        if end > sample.len() {
            return Err("bad OBU size".into());
        }
        // frame header, tile group, frame, redundant frame header
        if !inserted && matches!(typ, 3 | 4 | 6 | 7) {
            out.extend_from_slice(meta);
            inserted = true;
        }
        let payload = &sample[p..end];
        let old = typ == 5 && read_leb128(payload).is_ok_and(|(t, n)| t == 4 && payload[n..].starts_with(&T35_HDR10PLUS));
        if !old {
            out.extend_from_slice(&sample[i..end]);
        }
        i = end;
    }
    if !inserted {
        return Err("a temporal unit has no frame".into());
    }
    Ok(out)
}

/// Encoded per-frame payloads (presentation order) from an hdr10plus JSON file.
pub fn payloads(json_path: &str, codec: Codec) -> Res<Vec<Vec<u8>>> {
    let text = std::fs::read_to_string(json_path).map_err(|e| format!("Could not read {json_path}: {e}"))?;
    let root = MetadataJsonRoot::parse(&text).map_err(|e| format!("Not an HDR10+ JSON file: {e}"))?;
    let mut out = Vec::with_capacity(root.scene_info.len());
    for (i, e) in root.scene_info.iter().enumerate() {
        let m = Hdr10PlusMetadata::try_from(e).map_err(|e| format!("frame {i}: {e}"))?;
        let p = match codec {
            Codec::Hevc { .. } => hdr10plus::hevc::encode_hdr10plus_nal(&m, true),
            Codec::Av1 => m
                .encode_with_opts(&Hdr10PlusMetadataEncOpts { validate: true, with_country_code: true })
                .map(|t35| av1_metadata_obu(&t35)),
        }
        .map_err(|e| format!("frame {i}: {e}"))?;
        out.push(p);
    }
    Ok(out)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectResult {
    pub frames: usize,
    pub metadata: usize,
    pub warning: Option<String>,
}

/// Writes `output` = `input` (a single-track MP4) with HDR10+ from `json_path` in every frame.
///
/// `max_lead_in`: a stream copy cut with -ss can start with a few frames that can't be decoded
/// (leading pictures of an open GOP), so they were not measured. Up to this many missing frames
/// are taken to be those first frames (in presentation order) and get the first frame's metadata.
pub fn inject(input: &str, output: &str, json_path: &str, max_lead_in: usize, progress: impl FnMut(usize, usize) -> bool) -> Res<InjectResult> {
    let m = mp4::open(input)?;
    let codec = codec_of(&m.table.stsd)?;
    let meta = payloads(json_path, codec)?;
    let frames = m.table.sizes.len();
    let lead = frames.saturating_sub(meta.len());
    if meta.is_empty() || lead > max_lead_in {
        return Err(format!("The HDR10+ metadata has {} frames, the video has {frames}. The measured frames must be exactly the encoded ones.", meta.len()));
    }
    let warning = if meta.len() > frames {
        Some(format!("The HDR10+ metadata has {} frames, the video only {frames}; the rest is unused.", meta.len()))
    } else if lead > 0 {
        Some(format!("The first {lead} frames of the copy can't be decoded on their own; they got the metadata of the first measured frame."))
    } else {
        None
    };
    let rank: Vec<usize> = mp4::display_order(&m.table.pts).into_iter().map(|r| r.saturating_sub(lead)).collect();
    mp4::rewrite(
        m,
        output,
        |k, s| match codec {
            Codec::Hevc { nal_len } => hevc_sample(s, nal_len, &meta[rank[k]]),
            Codec::Av1 => av1_sample(s, &meta[rank[k]]),
        }
        .map_err(|e| format!("frame {k}: {e}")),
        progress,
    )?;
    Ok(InjectResult { frames, metadata: meta.len(), warning })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nal(typ: u8, body: &[u8]) -> Vec<u8> {
        let mut v = vec![typ << 1, 1];
        v.extend_from_slice(body);
        v
    }
    fn sample(nals: &[Vec<u8>]) -> Vec<u8> {
        let mut v = Vec::new();
        for n in nals {
            v.extend_from_slice(&(n.len() as u32).to_be_bytes());
            v.extend_from_slice(n);
        }
        v
    }

    #[test]
    fn hevc_sei_goes_before_the_first_slice_and_old_hdr10plus_is_dropped() {
        let old = nal(39, &[4, 9, 0xB5, 0x00, 0x3C, 0x00, 0x01, 0x04, 1, 2, 0x80]);
        let other_sei = nal(39, &[5, 2, 7, 7, 0x80]);
        let s = sample(&[nal(35, &[0x50]), other_sei.clone(), old, nal(1, &[0x80, 1, 2])]);
        let sei = nal(39, &[4, 1, 0xEE]);
        let out = hevc_sample(&s, 4, &sei).unwrap();
        assert_eq!(out, sample(&[nal(35, &[0x50]), other_sei, sei, nal(1, &[0x80, 1, 2])]));
    }

    #[test]
    fn hevc_rejects_broken_samples() {
        assert!(hevc_sample(&[0, 0, 0, 9, 1], 4, &[1]).is_err());
        assert!(hevc_sample(&sample(&[nal(35, &[0])]), 4, &[1]).is_err());
    }

    #[test]
    fn av1_metadata_after_sequence_header() {
        let obu = |typ: u8, body: &[u8]| {
            let mut v = vec![(typ << 3) | 2];
            leb128(body.len(), &mut v);
            v.extend_from_slice(body);
            v
        };
        let meta = av1_metadata_obu(&[0xB5, 0x00, 0x3C, 0x00, 0x01, 0x04, 0x01, 0x40]);
        assert_eq!(meta[0], 0x2A);
        let old = obu(5, &[4, 0xB5, 0x00, 0x3C, 0x00, 0x01, 0x04, 0x99, 0x80]);
        let s = [obu(1, &[1, 2, 3]), old, obu(6, &[9, 9])].concat();
        let out = av1_sample(&s, &meta).unwrap();
        assert_eq!(out, [obu(1, &[1, 2, 3]), meta.clone(), obu(6, &[9, 9])].concat());
        // a second pass replaces instead of adding
        assert_eq!(av1_sample(&out, &meta).unwrap(), out);
    }

    #[test]
    fn leb128_round_trip() {
        for v in [0usize, 1, 127, 128, 300, 1 << 20] {
            let mut b = Vec::new();
            leb128(v, &mut b);
            assert_eq!(read_leb128(&b).unwrap(), (v, b.len()));
        }
    }
}
