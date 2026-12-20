//! Media Foundation access units for WebCodecs. Adapted from Glass win_capture.
//! Keep both codec paths testable on platforms without COM.
/// The NAL units of Annex B `data` (each without its start code).
pub fn nal_units(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    starts
        .iter()
        .enumerate()
        .map(|(n, &s)| {
            let mut end = starts.get(n + 1).map_or(data.len(), |&next| next - 3);
            // A 4-byte start code's leading zero belongs to it, not to this NAL.
            while end > s && data[end - 1] == 0 && starts.get(n + 1).is_some() {
                end -= 1;
            }
            &data[s..end]
        })
        .filter(|n| !n.is_empty())
        .collect()
}


/// A decoder can join at any independently decodable frame. Some hardware
/// encoders send headers only on their output type or on the very first IDR.
#[derive(Debug, Default)]
pub struct ParamSets {
    hevc: bool,
    params: [Option<Vec<u8>>; 3],
}

impl ParamSets {
    pub fn new(hevc: bool) -> Self {
        Self { hevc, ..Self::default() }
    }

    pub fn hevc(&self) -> bool { self.hevc }

    fn kind(&self, header: u8) -> u8 {
        if self.hevc { (header >> 1) & 0x3f } else { header & 0x1f }
    }

    fn types(&self) -> &'static [u8] {
        if self.hevc { &[32, 33, 34] } else { &[7, 8] }
    }

    fn remember(&mut self, nal: &[u8]) {
        let kind = self.kind(nal[0]);
        if let Some(index) = self.types().iter().position(|&t| t == kind) {
            self.params[index] = Some(nal.to_owned());
        }
    }

    pub fn learn(&mut self, data: &[u8]) {
        for nal in nal_units(data) { self.remember(nal); }
    }

    pub fn known(&self) -> bool {
        self.params[..self.types().len()].iter().all(Option::is_some)
    }

    pub fn fix(&mut self, data: Vec<u8>) -> (Vec<u8>, bool) {
        let nals = nal_units(&data);
        let mut key = false;
        for n in &nals {
            self.remember(n);
            let t = self.kind(n[0]);
            // HEVC BLA, IDR or CRA. Encoders run without B-frames.
            key |= if self.hevc { (16..=21).contains(&t) } else { t == 5 };
        }
        if !key { return (data, false); }
        let mut out = Vec::with_capacity(data.len() + 128);
        let mut push = |n: &[u8]| {
            out.extend_from_slice(&[0, 0, 0, 1]);
            out.extend_from_slice(n);
        };
        // Keep an access unit delimiter first. Repeat a partial set exactly
        // once, in VPS/SPS/PPS order, even with mixed 3/4-byte start codes.
        let aud = if self.hevc { 35 } else { 9 };
        let mut rest = &nals[..];
        if let Some(first) = rest.first().filter(|n| self.kind(n[0]) == aud) {
            push(first);
            rest = &rest[1..];
        }
        for p in self.params.iter().flatten() { push(p); }
        for n in rest {
            if !self.types().contains(&self.kind(n[0])) { push(n); }
        }
        (out, true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nal_units_split_on_three_and_four_byte_start_codes() {
        let data = [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 4, 0];
        assert_eq!(nal_units(&data), vec![&[0x67, 1, 2][..], &[0x68, 3][..], &[0x65, 4, 0][..]]);
    }

    #[test]
    fn idrs_get_the_parameter_sets_they_lack() {
        let mut sets = ParamSets::default();
        let first = vec![0, 0, 0, 1, 0x67, 0xAA, 0, 0, 0, 1, 0x68, 0xBB, 0, 0, 0, 1, 0x65, 1];
        let (out, key) = sets.fix(first.clone());
        assert!(key);
        assert_eq!(out, first, "already complete");
        let (out, key) = sets.fix(vec![0, 0, 1, 0x41, 2]);
        assert!(!key);
        assert_eq!(out, vec![0, 0, 1, 0x41, 2], "P frames pass through");
        // A later IDR without them, after an access unit delimiter.
        let (out, key) = sets.fix(vec![0, 0, 0, 1, 0x09, 0xF0, 0, 0, 0, 1, 0x65, 3]);
        assert!(key);
        let types: Vec<u8> = nal_units(&out).iter().map(|n| n[0] & 0x1f).collect();
        assert_eq!(types, [9, 7, 8, 5]);
        assert_eq!(nal_units(&out)[1], &[0x67, 0xAA]);
    }

    #[test]
    fn parameter_sets_can_come_from_the_sequence_header() {
        let mut sets = ParamSets::default();
        assert!(!sets.known());
        sets.learn(&[0, 0, 0, 1, 0x67, 7, 0, 0, 0, 1, 0x68, 8]);
        assert!(sets.known());
        let (out, _) = sets.fix(vec![0, 0, 0, 1, 0x65, 9]);
        let types: Vec<u8> = nal_units(&out).iter().map(|n| n[0] & 0x1f).collect();
        assert_eq!(types, [7, 8, 5]);
    }


    #[test]
    fn hevc_partial_headers_are_reordered_and_cra_is_a_random_access_point() {
        let mut sets = ParamSets::new(true);
        assert!(sets.hevc());
        sets.learn(&[0,0,1,64,1,10,0,0,0,1,66,1,20]);
        assert!(!sets.known());
        let (data, key) = sets.fix(vec![0,0,1,70,1,0,0,1,68,1,33,0,0,1,42,1,55]);
        assert!(key && sets.known());
        let units = nal_units(&data);
        assert_eq!(units.iter().map(|n| n[0] >> 1).collect::<Vec<_>>(), [35,32,33,34,21]);
        assert_eq!(units[2], &[66,1,20]);
        for idr in [38, 40] {
            let (out,key) = sets.fix(vec![0,0,1,66,1,21,0,0,1,idr,1,32]);
            assert!(key);
            let units = nal_units(&out);
            assert_eq!(units.len(), 4);
            assert_eq!(units[1], &[66,1,21]);
        }
        assert!(!sets.fix(vec![0,0,1,2,1,12]).1);
    }
}
