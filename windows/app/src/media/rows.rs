//! A picture sent smaller than the screen, as on a slow link, or of a 4K one: a page that scrolls by 25 of the screen's rows moves by 12.5 of
//! its own at half the size. Nothing on it is then as it was anywhere, so OpenH264 takes it for a new scene and sends it whole, twice, and
//! from then on it counts as a film (Content in h264.rs), which smears type. With the whole screen's rows every scroll is by whole
//! ones, so none of what makes one quick (lines.rs, moved.rs, sharp.rs) was ever of use where the link needed it.
//!
//! How far a page scrolls isn't ours to say, but where each row of the picture is taken from is: up to half a row further up or
//! down, which nobody can see, what scrolled lands on whole rows again and is the same to the byte. What stands still (a task bar, a side
//! bar, the head of a page) stays where it was taken from. So the picture is laid out in tiles, a macroblock wide, and for every row of each
//! this says how far off its place it is read (yuv.rs does the reading).
//!
//! A page of small type flicked on after it was read, on a link a quarter faster than the bitrate, before and now (h264.rs,
//! a_flick_after_reading, December 2026):
//!   640 across, 400 kbit/s: the first picture after 425 and 29 ms, all of them 95 and 38 late, 68 and 89 a scroll, 23.9 and 31.6 dB
//!   960 across, 800 kbit/s: 496 and 28 ms, 101 and 36 late, 63 and 89 a scroll, 22.0 and 32.5 dB
//!   1280 across, 1600 kbit/s: 481 and 18 ms, 112 and 29 late, 63 and 89 a scroll, 23.5 and 37.2 dB
//! In the browser, over the relay at 1 Mbit/s (tests/e2e/look.bench.mjs, relay=1000,15, 25 scrolls each): the first after 406 and 73 ms, 28 and
//! 77 pictures in the 3 s after it (part of that is the host's, which finds the link's speed sooner).
//! Looking takes 1 to 2 ms a picture (placing_timings).
use super::yuv::Bgra;
use std::collections::HashMap;
use std::ops::Range;

/// So many of the picture's columns are one tile: a macroblock.
const TILE: usize = 16;
/// Where a page went is asked of this many tiles, those with the most that is new, ...
const ASKED: usize = 8;
/// ... and it takes the answers of this share of the screen's rows, all told, to believe it. (The pointer moving isn't a page.)
const SHARE: usize = 8;
/// Whether a row that is as it was scrolled or stood still is told by those this near to it, the nearest first.
const NEAR: [usize; 3] = [2, 8, 16];
/// So many of a tile's pixels say which row it is.
const SEEN: usize = 16;
/// After so many pictures that were mostly new with nothing scrolled it is a film: two of eight are looked at then, for a page might come.
const FILM: u32 = 30;
/// A thread for every so many of the screen's pixels.
const EACH: usize = 900_000;

pub struct Rows {
    /// The screen's part shown and the picture, in pixels.
    pub sizes: (usize, usize, usize, usize),
    /// One row of the picture is `num / den` of the screen's.
    num: i64,
    den: i64,
    /// Where each tile begins on the screen, and where the last one ends.
    edges: Vec<usize>,
    /// Each tile's rows of the screen, one number each (even: all of one colour), and those before.
    now: Vec<u64>,
    last: Vec<u64>,
    /// How far down from its place each row of each tile is read, in `den`ths of a row of the screen.
    by: Vec<i32>,
    /// Which rows of each tile scrolled for sure, which stood still for sure, and which aren't as they were: running totals.
    votes: Vec<[u32; 3]>,
    /// So many pictures in a row were mostly new and nothing had scrolled.
    films: u32,
}

impl Rows {
    /// None if the picture has as many rows as the screen, or more: nothing is ever between two.
    pub fn new((sw, sh, w, h): (usize, usize, usize, usize)) -> Option<Self> {
        if w == 0 || h == 0 || sh <= h || sw < w.max(SEEN) { return None; }
        let (mut a, mut b) = (sh, h);
        while b > 0 { (a, b) = (b, a % b); }
        let tiles = w.div_ceil(TILE);
        Some(Self { sizes: (sw, sh, w, h), num: (sh / a) as i64, den: (h / a) as i64, edges: (0..tiles).map(|t| t * TILE * sw / w).chain([sw]).collect(),
            now: vec![], last: vec![], by: vec![0; tiles * h], votes: vec![], films: 0 })
    }

    fn tiles(&self) -> usize { self.edges.len() - 1 }

    /// A new picture `src`, of which only the rows `changed` are new (None: any may be). Says which pairs of the picture's rows have to be
    /// made anew: `into` is still the last one.
    pub fn next(&mut self, src: &Bgra, changed: Option<&[Range<usize>]>) -> Vec<bool> {
        let ((_, sh, _, h), tiles) = (self.sizes, self.tiles());
        let mut on = vec![changed.is_none(); h.div_ceil(2)];
        self.films = if self.films == FILM + 8 { FILM + 1 } else { self.films + 1 };
        if self.films > FILM + 2 { self.now.clear(); } else {
            let first = self.now.is_empty();
            if changed.is_some() { self.last.clone_from(&self.now); } else { std::mem::swap(&mut self.last, &mut self.now); }
            self.now.resize(tiles * sh, 0);
            let every = [0..sh];
            for r in changed.filter(|_| !first).unwrap_or(&every) {
                let r = r.start.min(sh)..r.end.min(sh);
                if r.is_empty() { continue; }
                // (A 4K screen's 33 MB take one thread 3 ms.)
                let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 4);
                let each = r.len().div_ceil((r.len() * src.width / EACH).clamp(1, cores));
                let (edges, now) = (&self.edges, &mut self.now[r.start * tiles..r.end * tiles]);
                if each >= r.len() { number(src, edges, r.start, now); continue; }
                std::thread::scope(|s| for (i, now) in now.chunks_mut(each * tiles).enumerate() { s.spawn(move || number(src, edges, r.start + i * each, now)); });
            }
            if !first {
                // (Those read from elsewhere now.)
                let moved = if let Some(d) = self.scrolled() { self.films = 0; self.follow(d) } else { self.settle() };
                for (r, moved) in moved.iter().enumerate() { on[r / 2] |= moved; }
            }
        }
        // (And those that see a row that changed.)
        for r in changed.unwrap_or_default() {
            let (from, to) = (r.start as i64 * self.den / self.num - 2, r.end as i64 * self.den / self.num + 2);
            if r.start < r.end { on[from.max(0) as usize / 2..(to as usize / 2 + 1).min(h.div_ceil(2))].fill(true); }
        }
        on
    }

    /// How far below its place now most of what is new was, if it was anywhere.
    fn scrolled(&self) -> Option<i64> {
        let ((_, sh, ..), tiles) = (self.sizes, self.tiles());
        // Rows that say something (more than one colour) and aren't as they were.
        let mut new = vec![0usize; tiles];
        for (now, last) in self.now.chunks_exact(tiles).zip(self.last.chunks_exact(tiles)) {
            for ((n, now), last) in new.iter_mut().zip(now).zip(last) { *n += (now & 1 == 1 && now != last) as usize; }
        }
        let mut most: Vec<usize> = (0..tiles).filter(|t| new[*t] > 0).collect();
        most.sort_by_key(|t| std::cmp::Reverse(new[*t]));
        most.truncate(ASKED);
        let mut votes: HashMap<i64, usize> = HashMap::new();
        let mut at: HashMap<u64, Option<usize>, Same> = HashMap::with_capacity_and_hasher(sh, Same::default());
        for t in most {
            // (Rows found more than once say nothing.)
            at.clear();
            for (y, v) in self.last.iter().skip(t).step_by(tiles).enumerate().filter(|(_, v)| **v & 1 == 1) { at.entry(*v).and_modify(|e| *e = None).or_insert(Some(y)); }
            for y in 0..sh {
                let (now, last) = (self.now[y * tiles + t], self.last[y * tiles + t]);
                if now & 1 == 1 && now != last { if let Some(Some(from)) = at.get(&now) { *votes.entry(*from as i64 - y as i64).or_default() += 1; } }
            }
        }
        let all: usize = votes.values().sum();
        let (d, n) = votes.into_iter().max_by_key(|(d, n)| (*n, -d.abs()))?;
        (d != 0 && n >= sh / SHARE && n * 3 >= all).then_some(d)
    }

    /// What scrolled by `d` of the screen's rows is read from where it falls on whole rows of the picture. The rows read from elsewhere now.
    fn follow(&mut self, d: i64) -> Vec<bool> {
        let ((_, sh, _, h), tiles, wide) = (self.sizes, self.tiles(), self.tiles());
        let (now, last) = (&self.now, &self.last);
        let from = |y: usize| usize::try_from(y as i64 + d).ok().filter(|f| *f < sh);
        self.votes.clear();
        self.votes.resize((sh + 1) * wide, [0; 3]);
        let mut places: HashMap<i32, usize> = HashMap::new();
        let mut kinds = vec![(false, false); tiles];
        // The colour most of each tile's plain rows have (if more than half do).
        let mut ground = vec![(0u64, 0u32); tiles];
        for n in now.chunks_exact(tiles) {
            for (g, n) in ground.iter_mut().zip(n).filter(|(_, n)| **n & 1 == 0) { if g.1 == 0 { *g = (*n, 1); } else if g.0 == *n { g.1 += 1; } else { g.1 -= 1; } }
        }
        for y in 0..sh {
            let (n, l) = (&now[y * tiles..][..tiles], &last[y * tiles..][..tiles]);
            let source = from(y).map(|f| &last[f * tiles..][..tiles]);
            let above = if y > 0 { Some(&now[(y - 1) * tiles..][..tiles]) } else { None };
            for t in 0..tiles {
                kinds[t] = match source {
                    Some(s) => (n[t] == s[t] && n[t] != l[t], n[t] == l[t] && n[t] != s[t]),
                    // Nothing to have come from (new at the edge, or a bar there that stands still): only a row unlike the one above it tells, or
                    // one of another colour than the page is on.
                    None => (false, n[t] == l[t] && if n[t] & 1 == 1 { above.is_some_and(|a| a[t] != n[t]) } else { n[t] != ground[t].0 }),
                };
            }
            let (before, after) = self.votes.split_at_mut((y + 1) * wide);
            for (t, (a, b)) in after[..wide].iter_mut().zip(&before[y * wide..]).enumerate() { *a = [b[0] + kinds[t].0 as u32, b[1] + kinds[t].1 as u32, b[2] + (n[t] != l[t]) as u32]; }
            if let Some(f) = from(y) {
                let row = (f * h / sh).min(h - 1) * tiles;
                // (Every fourth: most of a page is read from the same place.)
                for t in (y % 4..tiles).step_by(4) { if kinds[t].0 { *places.entry(self.by[row + t]).or_default() += 1; } }
            }
        }
        let was = places.into_iter().max_by_key(|(by, n)| (*n, -by.abs())).map_or(0, |p| p.0) as i64;
        // Whole rows of the picture, `k`, and what is left over of them: at most half a row.
        let gone = d * self.den - was;
        let k = (2 * gone + self.num).div_euclid(2 * self.num);
        let by = (self.num * k - gone) as i32;
        let covers = (self.num / self.den) as usize + 1;
        let mut moved = vec![false; h];
        for (r, moved) in moved.iter_mut().enumerate() {
            let middle = ((2 * r as i64 + 1) * self.num / (2 * self.den)) as usize;
            let windows = NEAR.map(|n| (middle.saturating_sub(n) * wide, (middle + n + 1).min(sh) * wide));
            let own = (middle.saturating_sub(covers) * wide, (middle + covers + 1).min(sh) * wide);
            for (t, place) in self.by[r * tiles..][..tiles].iter_mut().enumerate() {
                let count = |(a, b): (usize, usize), what: usize| self.votes[b + t][what] - self.votes[a + t][what];
                // What is new goes with the page, near or far: between it and a task bar it can't be told, and what stands still isn't new.
                // What is as it was goes with what is near it; it may hold the end of a line that isn't looked at.
                let went = if count(own, 2) > 0 { count((0, sh * wide), 0) > 0 } else {
                    windows.iter().map(|w| (count(*w, 0), count(*w, 1))).find(|v| *v != (0, 0)).is_some_and(|(went, stood)| went >= stood)
                };
                if went && *place != by { *place = by; *moved = true; }
            }
        }
        moved
    }

    /// Nothing scrolled. With most of it new, all of it is read from its place again.
    fn settle(&mut self) -> Vec<bool> {
        let (h, tiles) = (self.sizes.3, self.tiles());
        let mut moved = vec![false; h];
        let (mut new, mut all) = (0, 0);
        for (now, last) in self.now.iter().zip(&self.last).filter(|(a, b)| (**a | **b) & 1 == 1) { all += 1; new += (now != last) as usize; }
        if new * 2 <= all { self.films = 0; } else {
            for (moved, by) in moved.iter_mut().zip(self.by.chunks_exact_mut(tiles)) { *moved = by.iter().any(|b| *b != 0); by.fill(0); }
        }
        moved
    }

    /// The stretches of the picture's row `r`: the screen's columns, and the rows that make it with their weights (in 1/4096).
    pub fn stretches(&self, r: usize) -> impl Iterator<Item = (Range<usize>, usize, Vec<u16>)> + '_ {
        let by = &self.by[r * self.tiles()..][..self.tiles()];
        let mut t = 0;
        std::iter::from_fn(move || {
            let (from, place) = (t, *by.get(t)?);
            while by.get(t) == Some(&place) { t += 1; }
            let top = self.num * r as i64 + place as i64;
            let (start, weights) = weights(top.max(0), (top + self.num).min(self.sizes.1 as i64 * self.den), self.den);
            Some((self.edges[from]..self.edges[t], start, weights))
        })
    }
}

/// For what is a good hash already.
#[derive(Default)]
struct Already(u64);
impl std::hash::Hasher for Already {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, _: &[u8]) { unreachable!() }
    // (The lowest bit is always set.)
    fn write_u64(&mut self, v: u64) { self.0 = v.rotate_right(1); }
}
type Same = std::hash::BuildHasherDefault<Already>;

/// The samples from `a` to `b`, in `den`ths of one: the first, and what each counts for (in 1/4096). The same wherever `a` lies between two.
pub fn weights(a: i64, b: i64, den: i64) -> (usize, Vec<u16>) {
    let (first, last, all) = (a / den, (b + den - 1) / den, b - a);
    let mut q: Vec<u16> = (first..last).map(|s| (((b.min((s + 1) * den) - a.max(s * den)) * 8192 + all) / (2 * all)) as u16).collect();
    // Make the weights add up to exactly 4096 so flat colours stay flat.
    let total: i32 = q.iter().map(|x| *x as i32).sum();
    if let Some(m) = q.iter_mut().max() { *m = (*m as i32 + 4096 - total) as u16; }
    (first as usize, q)
}

/// One number for each tile of the rows from `first` on: odd, or even if what is looked at of it is one colour. That is half of SEEN pixels at
/// either side of it: all of them took twice as long, as long as the scaling itself, and from its middle alone the first letters of
/// a column, a few pixels into a tile, were left behind by half a row.
fn number(src: &Bgra, edges: &[usize], first: usize, out: &mut [u64]) {
    let mix = |h: u64, v: u64| (h ^ v).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    const HALF: usize = SEEN / 2;
    let sides: Vec<(usize, usize)> = edges.windows(2).map(|e| (e[0].min(src.width - HALF) * 4, e[1].saturating_sub(HALF) * 4)).collect();
    for (y, out) in out.chunks_exact_mut(sides.len()).enumerate() {
        let row = &src.data[(first + y) * src.stride..][..src.width * 4];
        for (o, (left, right)) in out.iter_mut().zip(&sides) {
            let (a, b): (&[u8; HALF * 4], &[u8; HALF * 4]) = (row[*left..][..HALF * 4].try_into().unwrap(), row[*right..][..HALF * 4].try_into().unwrap());
            let two = |p: &[u8; HALF * 4], i: usize| u64::from_le_bytes(p[i * 8..][..8].try_into().unwrap());
            let (a, b): ([u64; HALF / 2], [u64; HALF / 2]) = (std::array::from_fn(|i| two(a, i)), std::array::from_fn(|i| two(b, i)));
            let one = a[0] as u32 as u64;
            let differs = a.iter().chain(&b).fold(0, |d, v| d | (v ^ (one << 32 | one)));
            // (In four numbers that don't wait for each other.)
            let lanes: [u64; 4] = std::array::from_fn(|k| mix(mix(2 * k as u64 + 1, a[k]), b[k]));
            *o = if differs == 0 { one << 1 } else { lanes.into_iter().fold(0, |h, l| mix(h, l).rotate_left(29)) | 1 };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::yuv::{Converter, I420};
    use super::*;

    const SW: usize = 1920;
    const SH: usize = 1080;

    /// Lines of "text", each unlike the others, on white (`at`: how far down the page), BGRA.
    fn page(at: usize) -> Vec<u8> {
        let mut p = vec![255u8; SW * SH * 4];
        for y in 0..SH { type_on(&mut p, y, at + y, 0..SW, 60); }
        p
    }

    /// The row `line` of a page of type, in the columns `x` of the picture's row `y`.
    fn type_on(p: &mut [u8], y: usize, line: usize, x: Range<usize>, ink: u8) {
        if line % 23 >= 13 { return; }
        for c in x.clone().step_by(2) {
            let v = (line as u64 * 7919 + c as u64 / 2 * 104_729).wrapping_mul(0x9e37_79b9_7f4a_7c15);
            let v = ((v ^ v >> 31).wrapping_mul(0xbf58_476d_1ce4_e5b9) >> 56) as u32;
            if v < 90 { p[(y * SW + c) * 4..][..8.min((x.end - c) * 4)].fill(ink + (v as u8 & 31)); }
        }
    }

    /// The same, but a margin, with what doesn't scroll: a head of 97 rows, a bar at the left, and a task bar of 47 rows.
    fn framed(at: usize) -> Vec<u8> {
        let mut p = page(at);
        for y in 0..SH {
            let (head, bar) = (y < 97, y >= SH - 47);
            let wide = if head || bar { SW } else { 256 };
            p[y * SW * 4..][..wide * 4].fill(if bar { 40 } else { 225 });
            if bar { if (SH - 35..SH - 12).contains(&y) { for b in 0..9 { type_on(&mut p, y, 5000 + (y % 13), 700 + b * 60..732 + b * 60, 150); } } }
            else {
                // (The page's lines begin with the last two pixels of a tile.)
                if !head { p[(y * SW + 256) * 4..][..78 * 4].fill(255); }
                type_on(&mut p, y, 9000 + y, 20..if head { 900 } else { 230 }, 20);
            }
        }
        p
    }

    fn shown(c: &mut Converter, p: &[u8], w: usize, h: usize) -> I420 {
        let mut out = I420::new(w, h);
        c.convert(&Bgra { width: SW, height: SH, stride: SW * 4, data: p }, w, h, &mut out);
        out
    }

    /// The picture's rows of `now` that are, `k` further down, those of `last`: the shares of the columns `x` in the rows `y`, at the best `k`.
    fn found(now: &I420, last: &I420, x: Range<usize>, y: Range<usize>) -> (isize, f64) {
        let same = |k: isize| y.clone().filter(|r| usize::try_from(*r as isize + k).is_ok_and(|f| y.contains(&f)
            && now.y[r * now.width..][x.clone()] == last.y[f * now.width..][x.clone()])).count();
        (-200..200).map(|k| (k, same(k) as f64 / y.clone().filter(|r| y.contains(&((*r as isize + k).max(0) as usize))).count().max(1) as f64)).max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.abs().cmp(&a.0.abs()))).unwrap()
    }

    #[test]
    fn what_scrolls_lands_on_whole_rows_and_what_stands_still_stays() {
        for (w, h) in [(960, 540), (640, 360), (1280, 720), (1600, 900), (854, 480)] {
            let mut c = Converter::default();
            let mut at = 0;
            let mut last = shown(&mut c, &framed(at), w, h);
            assert!(last.y == shown(&mut Converter::default(), &framed(at), w, h).y, "the first one is as ever");
            let scale = SH as f64 / h as f64;
            // (Its head, side and task bars, but for the row or the column they share with the page.)
            let (head, side, bar) = ((97.0 / scale) as usize, (256.0 / scale) as usize, ((SH - 47) as f64 / scale).ceil() as usize);
            for by in [25isize, 1, 7, 63, -11, 130, -4, 2, 41] {
                at = (at as isize + by + 400) as usize - 400;
                let now = shown(&mut c, &framed(at), w, h);
                let (k, share) = found(&now, &last, side + 17..w, head + 2..bar - 1);
                // (Half a row off before, and half a row off now.)
                assert!((k as f64 * scale - by as f64).abs() <= scale + 1e-6, "{w}: by {by}, found at {k}");
                assert!(share > 0.97, "{w}: by {by}, {:.0}% as it was", share * 100.0);
                let still = |r: Range<usize>, x: Range<usize>| {
                    let same: usize = r.clone().map(|r| now.y[r * w..][x.clone()].iter().zip(&last.y[r * w..][x.clone()]).filter(|(a, b)| a == b).count()).sum();
                    same as f64 / (r.len() * x.len()) as f64
                };
                for (what, r, x) in [("head", 0..head - 1, 0..w), ("task bar", bar..h, 0..w), ("side", head + 1..bar - 1, 0..side - 1)] {
                    assert!(still(r.clone(), x.clone()) > 0.999, "{w}: by {by}, the {what}: {}", still(r, x));
                }
                last = now;
            }
            let rows = Rows::new((SW, SH, w, h)).unwrap();
            assert_eq!(rows.num * h as i64, rows.den * SH as i64);
        }
    }

    #[test]
    fn nothing_is_ever_read_from_more_than_half_a_row_off() {
        let (w, h) = (1280, 720);
        let mut rows = Rows::new((SW, SH, w, h)).unwrap();
        let mut at = 0;
        for by in [0usize, 1, 1, 1, 5, 25, 26, 3, 3, 3] {
            at += by;
            let p = page(at);
            rows.next(&Bgra { width: SW, height: SH, stride: SW * 4, data: &p }, None);
            assert!(rows.by.iter().all(|b| 2 * (*b as i64).abs() <= rows.num), "after {at}: {:?}", rows.by.iter().max());
            for r in [0, 1, 300, h - 1] {
                let s: Vec<_> = rows.stretches(r).collect();
                assert_eq!((s[0].0.start, s.last().unwrap().0.end), (0, SW));
                for (_, start, weights) in s { assert_eq!(weights.iter().map(|v| *v as u32).sum::<u32>(), 4096); assert!(start + weights.len() <= SH); }
            }
        }
    }

    #[test]
    fn another_page_is_read_from_its_place_again_and_a_still_changes_nothing() {
        let (w, h) = (960, 540);
        let mut c = Converter::default();
        shown(&mut c, &page(0), w, h);
        let off = shown(&mut c, &page(25), w, h);
        assert!(off.y != shown(&mut Converter::default(), &page(25), w, h).y, "half a row off");
        // The same screen at the size of a still, and then as it was: not a byte is another.
        for (sw, sh) in [(1920, 1080), (1600, 900)] {
            shown(&mut c, &page(25), sw, sh);
            let again = shown(&mut c, &page(25), w, h);
            assert!(again.y == off.y && again.u == off.u && again.v == off.v, "after {sw}x{sh}");
        }
        let another = shown(&mut c, &framed(7000), w, h);
        assert!(another.y == shown(&mut Converter::default(), &framed(7000), w, h).y);
    }

    /// A key typed, the pointer moved: neither is a page that scrolls.
    #[test]
    fn small_changes_move_nothing() {
        let (w, h) = (960, 540);
        let mut c = Converter::default();
        let mut p = framed(0);
        shown(&mut c, &p, w, h);
        for i in 0..6 {
            let mut now = p.clone();
            for y in 0..30 { type_on(&mut now, 300 + i * 7 + y, 23 * 400 + y % 13, 900..932, 0); }
            if i == 3 { type_on(&mut p, 500, 23 * 77, 600..640, 0); }
            assert!(shown(&mut c, &now, w, h).y == shown(&mut Converter::default(), &now, w, h).y, "{i}");
        }
    }

    /// Windows says which rows changed: only those are looked at and made, with the same picture for it.
    #[test]
    fn a_part_that_scrolls_is_the_same_by_its_rows_alone() {
        for (w, h) in [(960, 540), (1280, 720)] {
            let (mut a, mut b) = (Converter::default(), Converter::default());
            let (mut whole, mut part) = (I420::new(w, h), I420::new(w, h));
            for (i, at) in [0usize, 25, 26, 59, 60].into_iter().enumerate() {
                let p = framed(at);
                let src = Bgra { width: SW, height: SH, stride: SW * 4, data: &p };
                a.convert(&src, w, h, &mut whole);
                b.convert_changed(&src, w, h, &mut part, if i > 0 { Some(&[97..SH - 47]) } else { None });
                assert!(whole.y == part.y && whole.u == part.u && whole.v == part.v, "{w}: {at}");
            }
        }
    }

    /// How long looking for it takes: `cargo test --release placing_timings -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn placing_timings() {
        for (w, h) in [(960usize, 540usize), (1280, 720)] {
            let pages: Vec<Vec<u8>> = (0..8).map(|i| framed(i * 25)).collect();
            let mut rows = Rows::new((SW, SH, w, h)).unwrap();
            let mut parts = [0.0f64; 3];
            for i in 0..80 {
                let src = Bgra { width: SW, height: SH, stride: SW * 4, data: &pages[i % 8] };
                let t = std::time::Instant::now();
                std::mem::swap(&mut rows.now, &mut rows.last);
                rows.now.resize(rows.tiles() * SH, 0);
                number(&src, &rows.edges, 0, &mut rows.now);
                parts[0] += t.elapsed().as_secs_f64() * 1000.0 / 80.0;
                if i == 0 { continue; }
                let t = std::time::Instant::now();
                let d = rows.scrolled();
                parts[1] += t.elapsed().as_secs_f64() * 1000.0 / 80.0;
                let t = std::time::Instant::now();
                if let Some(d) = d { rows.follow(d); }
                parts[2] += t.elapsed().as_secs_f64() * 1000.0 / 80.0;
            }
            println!("numbers {:.2} ms, where to {:.2}, following {:.2}", parts[0], parts[1], parts[2]);
            let (mut c, mut out) = (Converter::default(), I420::new(w, h));
            let (mut look, mut all) = (vec![], vec![]);
            for i in 0..160 {
                let src = Bgra { width: SW, height: SH, stride: SW * 4, data: &pages[i % 8] };
                let t = std::time::Instant::now();
                rows.next(&src, None);
                look.push(t.elapsed().as_secs_f64() * 1000.0);
                let t = std::time::Instant::now();
                c.convert(&src, w, h, &mut out);
                all.push(t.elapsed().as_secs_f64() * 1000.0);
            }
            look.sort_by(f64::total_cmp); all.sort_by(f64::total_cmp);
            println!("1920x1080 to {w}x{h}, a page that scrolls: looking {:.2} ms, with all of the scaling {:.2}", look[80], all[80]);
        }
    }
}
