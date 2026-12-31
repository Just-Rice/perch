//! On a slow link the running picture is small (960 or 1280 across), so that a scroll starts at once; and there it stayed for
//! as long as somebody read, soft, with the link idle. So once the screen has stood still for a moment, one picture of
//! it at the size the viewer shows goes along beside the running one, which knows nothing of it: no new encoder, no whole picture,
//! and the next scroll starts as it always did. The host sends it bit by bit when nothing else wants the link (host
//! still.mjs), and the page puts it over the small one (site viewer/still.js).
//!
//! What it shows must be on the screen, though. The page can't tell by looking: dim type that has changed differs from the
//! still by some 55 levels, and type that hasn't by up to 59, for the small picture is coarse. Here the pixels are exact: every new
//! picture is held against the one the still was made with, and the host is told which blocks of 16 are no longer as they
//! were. There the page shows the running picture.
use crate::media::h264::H264;
use crate::media::yuv::I420;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Nothing new on the screen for this long: it is being read. (A caret blinks every 530 ms, and this fits between.)
const QUIET: Duration = Duration::from_millis(400);
/// After a small change (a word typed) a new one waits until no more of the picture has changed for a while, and comes this often at
/// most; after next to none (a caret, a clock, the pointer elsewhere) hardly ever.
const QUIET_SMALL: Duration = Duration::from_millis(2000);
const SMALL_EVERY: Duration = Duration::from_secs(10);
const FEW: usize = 6;
const FEW_EVERY: Duration = Duration::from_secs(60);
/// More of the picture than this has changed: what is left to send of the still isn't worth it, and another is due soon.
const MUCH: f64 = 0.04;
/// ... and this: nothing of it is worth showing.
const MOST: f64 = 0.25;
/// Only for one that has at least this many times the pixels across.
const WORTH: f64 = 1.2;
/// How coarse it may be: a page of small type at 1920x1080 is 246 KB at 29 (37.7 dB), 200 at 33, 150 at 37, 110 at 41. The first that
/// fits is sent: at most FITS bytes for every kbit/s the link carries, some five seconds of it; or the last, whatever it takes.
/// (Right after a scroll a 1 Mbit/s link counts as one of 300, and nothing that fitted that was fine enough to be tried.)
const QPS: [u8; 4] = [29, 33, 37, 41];
const FITS: usize = 400;
/// A block that is as it was again counts as changed for this long: a caret, or the pointer passing, isn't said again and again.
const AGAIN: Duration = Duration::from_millis(1200);
/// So many blocks to either side of a changed one count too: the next letter typed is mostly in them, and waits for no word of ours.
const BESIDE: usize = 2;
const BLOCK: usize = 16;

/// A block of the running picture: not as in the still now, when it last wasn't, and whether the viewer knows.
#[derive(Clone, Copy, Default)]
struct Block { other: bool, at: Option<Instant>, told: bool }

pub struct Stills {
    /// The longest edge the viewer shows, when it can take one.
    edge: Option<u32>,
    last_new: Instant,
    made_at: Option<Instant>,
    /// The running picture when the last one was made: its lightness, and its two planes of colour.
    base: Vec<u8>,
    colour: [Vec<u8>; 2],
    size: (usize, usize),
    blocks: Vec<Block>,
    /// How many blocks differ from it, and when one more last did.
    other: usize,
    grew_at: Instant,
    /// How much of the change was said (0, MUCH, MOST).
    told: f64,
    id: Arc<AtomicU32>,
    /// The last one's number: what is said of changed blocks is said of it.
    made: u32,
    busy: Arc<AtomicBool>,
}

/// Marks the blocks (`cols` to a row, `block` pixels each way in this plane) in which the plane `is` is not as it `was`.
fn differing(blocks: &mut [Block], cols: usize, was: &[u8], is: &[u8], width: usize, block: usize) {
    for ((a, b), blocks) in was.chunks(width * block).zip(is.chunks(width * block)).zip(blocks.chunks_mut(cols)) {
        if a == b { continue; }
        for (a, b) in a.chunks_exact(width).zip(b.chunks_exact(width)) {
            if a == b { continue; }
            for (k, (a, b)) in blocks.iter_mut().zip(a.chunks(block).zip(b.chunks(block))) { k.other |= a != b; }
        }
    }
}

impl Stills {
    pub fn new(edge: Option<u32>, now: Instant) -> Self {
        Self { edge, last_new: now, made_at: None, base: vec![], colour: Default::default(), size: (0, 0), blocks: vec![], other: 0, grew_at: now, told: 0.0,
            id: Default::default(), made: 0, busy: Default::default() }
    }

    /// Other still pictures from now on, or none.
    pub fn set_edge(&mut self, edge: Option<u32>) -> Option<Value> { if self.edge == edge { return None; } self.edge = edge; self.forget() }

    /// The running picture is another from now on (its size, or the part of the screen): nothing holds the last still against it.
    pub fn forget(&mut self) -> Option<Value> {
        self.id.fetch_add(1, Ordering::SeqCst); // one still being made isn't sent
        let had = !self.base.is_empty() && self.told < MOST;
        self.base.clear();
        self.blocks.clear();
        had.then(|| json!({"e": "still-stale", "share": 1.0}))
    }

    /// A picture came off the screen: what the host has to know of it, before the picture goes there.
    pub fn new_picture(&mut self, pic: &I420, now: Instant) -> Option<Value> {
        if self.base.is_empty() || self.size != (pic.width, pic.height) { self.last_new = now; return None; }
        let (cols, was) = (pic.width.div_ceil(BLOCK), self.other);
        let mut news = false;
        self.other = 0;
        for k in &mut self.blocks { k.other = false; }
        differing(&mut self.blocks, cols, &self.base, &pic.y, pic.width, BLOCK);
        // (Colour too: a link that turns red may be as light as it was.)
        for (was, is) in self.colour.iter().zip([&pic.u, &pic.v]) { differing(&mut self.blocks, cols, was, is, pic.chroma_width(), BLOCK / 2); }
        for k in self.blocks.iter_mut().filter(|k| k.other) { news |= k.at.is_none(); k.at = Some(now); self.other += 1; }
        // (The running picture is read again after each still: the same one is no news.)
        if self.other > 0 || was > 0 { self.last_new = now; }
        if news { self.grew_at = now; }
        let share = self.share();
        for limit in [MOST, MUCH] {
            if share > limit && self.told < limit {
                self.told = limit;
                self.id.fetch_add(1, Ordering::SeqCst); // (one still being made isn't sent)
                if limit == MOST { return Some(json!({"e": "still-stale", "share": share})); }
            }
        }
        if self.told >= MOST { return None; }
        self.tell(now, false)
    }

    /// Now and then while nothing new comes: blocks long as they were again show the still again.
    pub fn quiet(&mut self, now: Instant) -> Option<Value> {
        if self.base.is_empty() || self.told >= MOST { None } else { self.tell(now, true) }
    }

    /// The blocks where the viewer has to change over, if there are any. Those that are as they were again only if `back`.
    fn tell(&mut self, now: Instant, back: bool) -> Option<Value> {
        for k in &mut self.blocks { if !k.other && k.at.is_some_and(|t| now.saturating_duration_since(t) > AGAIN) { k.at = None; } }
        let cols = self.size.0.div_ceil(BLOCK);
        let (mut on, mut off) = (vec![], vec![]);
        for (r, row) in self.blocks.chunks_mut(cols).enumerate() {
            let (mut near, mut i) = (0, 0); // blocks beyond one that differs, still to be counted with it
            let mut want = vec![false; row.len()];
            while i < row.len() {
                if row[i].at.is_some() { near = BESIDE + 1; for w in &mut want[i.saturating_sub(BESIDE)..i] { *w = true; } }
                if near > 0 { want[i] = true; near -= 1; }
                i += 1;
            }
            for (c, (k, want)) in row.iter_mut().zip(want).enumerate() {
                if want == k.told || !(want || back) { continue; }
                k.told = want;
                if want { &mut on } else { &mut off }.push(r * cols + c);
            }
        }
        (!on.is_empty() || !off.is_empty()).then(|| json!({"e": "still-changed", "id": self.made, "on": on, "off": off, "share": self.share()}))
    }

    fn share(&self) -> f64 { self.other as f64 / self.blocks.len().max(1) as f64 }

    /// The size of the still to make now, if it is time for one. `whole`: what is shown, in pixels; `small`: the running picture.
    pub fn due(&self, whole: (u32, u32), small: (usize, usize), now: Instant) -> Option<(usize, usize)> {
        let edge = self.edge?;
        if self.busy.load(Ordering::SeqCst) { return None; }
        let (since, made) = (|t: Instant| now.saturating_duration_since(t), !self.base.is_empty());
        if since(self.last_new) < QUIET && (!made || self.told >= MUCH) { return None; }
        if made && self.told < MUCH {
            let every = if self.other > FEW { SMALL_EVERY } else { FEW_EVERY };
            if self.other == 0 || since(self.grew_at) < QUIET_SMALL || self.made_at.is_some_and(|t| since(t) < every) { return None; }
        }
        let (w, h) = crate::sizing::output_size(whole.0, whole.1, edge);
        (w.max(h) as f64 >= WORTH * small.0.max(small.1) as f64).then_some((w as usize, h as usize))
    }

    /// The screen couldn't be read just then.
    pub fn later(&mut self, now: Instant) { self.last_new = now; self.grew_at = now; }

    /// Encodes `big` on a thread of its own, for a link of `kbps`, and gives it to `send` (with its number and the running picture's
    /// size) unless the screen has moved on.
    pub fn make(&mut self, big: I420, small: &I420, kbps: u32, now: Instant, send: impl FnOnce(u32, (usize, usize), &[u8]) + Send + 'static) {
        self.base.clear();
        self.base.extend_from_slice(&small.y);
        self.colour = [small.u.clone(), small.v.clone()];
        self.size = (small.width, small.height);
        self.blocks.clear();
        self.blocks.resize(small.width.div_ceil(BLOCK) * small.height.div_ceil(BLOCK), Block::default());
        (self.other, self.told, self.made_at) = (0, 0.0, Some(now));
        let id = self.id.fetch_add(1, Ordering::SeqCst) + 1;
        self.made = id;
        self.busy.store(true, Ordering::SeqCst);
        let (last, busy, size) = (self.id.clone(), self.busy.clone(), self.size);
        let made = std::thread::Builder::new().name("roost-still".into()).spawn(move || {
            let t = Instant::now();
            for qp in QPS {
                if last.load(Ordering::SeqCst) != id { break; }
                match H264::still(&big, qp) {
                    Ok(data) if data.len() <= kbps as usize * FITS || qp == QPS[QPS.len() - 1] => {
                        if last.load(Ordering::SeqCst) == id {
                            crate::info!("a still {}x{} picture for reading: {} KB (QP {qp}, {} ms)", big.width, big.height, data.len() / 1000, t.elapsed().as_millis());
                            send(id, size, &data);
                        }
                        break;
                    }
                    Ok(_) => {}
                    Err(e) => { crate::warn!("no still picture: {e}"); break; }
                }
            }
            busy.store(false, Ordering::SeqCst);
        });
        if made.is_err() { self.busy.store(false, Ordering::SeqCst); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const WHOLE: (u32, u32) = (1920, 1080);
    const SMALL: (usize, usize) = (960, 540);
    fn at(t0: Instant, ms: u64) -> Instant { t0 + Duration::from_millis(ms) }
    fn page(seed: usize) -> I420 {
        let mut p = I420::new(960, 540);
        for (i, y) in p.y.iter_mut().enumerate() { *y = if (i / 7 + (i / 960 + seed) / 11).is_multiple_of(3) { 40 } else { 230 }; }
        p
    }
    /// The page with a mark so many pixels wide, 200 across and 100 down: block 12 of row 6.
    fn marked(wide: usize) -> I420 {
        let mut p = page(0);
        for y in 100..110 { p.y[y * 960 + 200..y * 960 + 200 + wide].fill(7); }
        p
    }
    /// One made at `now`, and nothing on its way any more.
    fn made(s: &mut Stills, small: &I420, now: Instant) {
        s.make(I420::new(64, 64), small, 1000, now, |_, _, _| {});
        while s.busy.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(1)); }
    }
    fn reading(t0: Instant) -> Stills {
        let mut s = Stills::new(Some(1920), t0);
        s.new_picture(&page(0), t0);
        made(&mut s, &page(0), at(t0, 400));
        s
    }

    #[test]
    fn one_is_due_once_the_screen_stands_still_and_not_again_until_it_changed() {
        let (t0, a, b) = (Instant::now(), page(0), page(5));
        let mut s = Stills::new(Some(1920), t0);
        s.new_picture(&a, t0);
        assert_eq!(s.due(WHOLE, SMALL, at(t0, 300)), None, "it has only just stopped");
        assert_eq!(s.due(WHOLE, SMALL, at(t0, 400)), Some((1920, 1080)));
        made(&mut s, &a, at(t0, 400));
        assert_eq!(s.new_picture(&a, at(t0, 440)), None, "the running picture, read again");
        assert_eq!(s.due(WHOLE, SMALL, at(t0, 60_000)), None, "nothing has changed");
        let e = s.new_picture(&b, at(t0, 61_000)).expect("scrolled on");
        assert!(e["e"] == "still-stale" && e["share"].as_f64().unwrap() > 0.9, "{e}");
        assert_eq!(s.new_picture(&page(9), at(t0, 61_033)), None, "said once");
        assert_eq!(s.due(WHOLE, SMALL, at(t0, 61_300)), None);
        assert!(s.due(WHOLE, SMALL, at(t0, 61_440)).is_some());
    }

    #[test]
    fn the_viewer_is_told_where_the_screen_is_no_longer_as_in_the_still() {
        let t0 = Instant::now();
        let mut s = reading(t0);
        let row = 6 * 60; // (60 blocks across)
        let e = s.new_picture(&marked(2), at(t0, 1000)).unwrap();
        assert_eq!(e["id"], json!(s.made));
        assert_eq!((&e["e"], &e["on"], &e["off"]), (&json!("still-changed"), &json!([row + 10, row + 11, row + 12, row + 13, row + 14]), &json!([])));
        // The next letter is in what was said already; one further on isn't.
        assert_eq!(s.new_picture(&marked(8), at(t0, 1100)), None);
        assert_eq!(s.new_picture(&marked(20), at(t0, 1200)).unwrap()["on"], json!([row + 15]));
        // As it was again: the still shows there again, but not at once.
        assert_eq!(s.new_picture(&page(0), at(t0, 1300)), None);
        assert_eq!(s.quiet(at(t0, 1600)), None);
        let e = s.quiet(at(t0, 2600)).unwrap();
        assert_eq!((&e["on"], &e["off"]), (&json!([]), &json!((row + 10..row + 16).collect::<Vec<_>>())));
        assert_eq!(s.quiet(at(t0, 9000)), None);
    }

    /// Only its colour changes, as light as before: the second plane of it, 24 pixels down and 200 across.
    #[test]
    fn a_change_of_colour_alone_counts_too() {
        let t0 = Instant::now();
        let (mut s, mut p) = (reading(t0), page(0));
        p.v[12 * 480 + 100] = 200;
        let e = s.new_picture(&p, at(t0, 1000)).unwrap();
        assert_eq!(e["on"], json!([60 + 10, 60 + 11, 60 + 12, 60 + 13, 60 + 14]));
    }

    #[test]
    fn a_blinking_caret_is_said_once_and_brings_hardly_any() {
        let (t0, a, caret) = (Instant::now(), page(0), marked(2));
        let mut s = reading(t0);
        for i in 0..100u64 {
            let now = at(t0, 1000 + i * 530);
            assert_eq!(s.new_picture(if i % 2 == 0 { &caret } else { &a }, now).is_some(), i == 0, "blink {i}");
            assert_eq!(s.quiet(at(t0, 1000 + i * 530 + 500)), None);
            assert_eq!(s.due(WHOLE, SMALL, at(t0, 1000 + i * 530 + 500)), None, "blink {i}");
        }
    }

    #[test]
    fn a_word_typed_brings_one_in_the_end_though_the_caret_blinks_on() {
        let t0 = Instant::now();
        let mut s = reading(t0);
        for i in 0..10 { s.new_picture(&marked(16 * (i as usize + 1)), at(t0, 6000 + i * 100)); }
        for i in 0..5 { s.new_picture(&marked(160 + i as usize % 2), at(t0, 7000 + i * 530)); }
        assert_eq!(s.due(WHOLE, SMALL, at(t0, 9500)), None, "ten seconds from one to the next");
        assert!(s.due(WHOLE, SMALL, at(t0, 10_400)).is_some());
    }

    #[test]
    fn none_for_a_picture_that_is_large_enough_or_a_viewer_that_takes_none() {
        let (t0, a) = (Instant::now(), page(0));
        let mut s = Stills::new(None, t0);
        s.new_picture(&a, t0);
        assert_eq!(s.due(WHOLE, SMALL, at(t0, 5000)), None);
        assert_eq!(s.set_edge(Some(1280)), None, "there was none to take back");
        assert_eq!(s.due(WHOLE, SMALL, at(t0, 5000)), Some((1280, 720)));
        assert_eq!(s.due(WHOLE, (1280, 720), at(t0, 5000)), None);
        assert_eq!(s.due((1024, 768), (960, 720), at(t0, 5000)), None, "hardly larger");
        made(&mut s, &a, at(t0, 5000));
        assert_eq!(s.set_edge(None).unwrap()["share"], json!(1.0), "and now there is");
    }

    #[test]
    fn one_the_screen_has_moved_on_from_is_not_sent() {
        let (t0, a) = (Instant::now(), page(0));
        let mut s = Stills::new(Some(1920), t0);
        s.new_picture(&a, t0);
        let sent = Arc::new(Mutex::new(vec![]));
        for moves in [false, true] {
            let to = sent.clone();
            s.make(I420::new(1920, 1080), &a, 50_000, t0, move |id, size, d| to.lock().unwrap().push((id, size, d.len())));
            if moves { s.new_picture(&page(5), at(t0, 10)); }
            while s.busy.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(1)); }
            assert_eq!(sent.lock().unwrap().len(), 1, "moves: {moves}");
        }
        assert_eq!(sent.lock().unwrap()[0].1, SMALL);
    }
}

#[cfg(test)]
mod measure {
    use super::*;
    use crate::media::synthetic::Page;

    /// ROOST_SYNTHETIC_PAGE=<png> cargo test --release still_sizes -- --ignored --nocapture
    #[test]
    #[ignore]
    fn still_sizes() {
        let mut p = Page::asked().expect("ROOST_SYNTHETIC_PAGE");
        let mut pic = I420::new(1920, 1080);
        p.draw(&mut pic, 0, None);
        for qp in [23, 26, 29, 33, 37, 40] {
            let t = Instant::now();
            let d = H264::still(&pic, qp).unwrap();
            let took = t.elapsed().as_millis();
            use openh264::formats::YUVSource;
            let mut dec = openh264::decoder::Decoder::new().unwrap();
            let got = dec.decode(&d).unwrap().or_else(|| None);
            let psnr = got.map(|g| { let (s, y) = (g.strides().0, g.y()); let e: f64 = (0..1080).flat_map(|r| (0..1920).map(move |c| (r, c))).map(|(r, c)| (y[r * s + c] as f64 - pic.y[r * 1920 + c] as f64).powi(2)).sum::<f64>() / (1920.0 * 1080.0); 10.0 * (65025.0 / e.max(1e-9)).log10() });
            println!("QP {qp}: {} KB in {took} ms, luma PSNR {psnr:?}", d.len() / 1000);
        }
    }
}
