//! --synthetic: a moving test pattern and a test tone instead of the real screen and sound, the same on every
//! machine. Tests and CI use it (no desktop or sound card needed), and it works on any OS for development.
//!
//! With ROOST_SYNTHETIC_PAGE=<a PNG as wide as the pretend display, or wider> it is that page instead: a still screen, as
//! somebody reading has. With ROOST_SYNTHETIC_READING=<seconds> as well, that long of it and then three flicks that glide out in
//! three seconds, over and over.
use super::yuv::{Bgra, Converter, I420};
use std::path::Path;
use std::time::Duration;

/// The pretend display: 1920×1080 pixels, id 1.
pub const DISPLAY_ID: u32 = 1;
pub const DISPLAY_W: u32 = 1920;
pub const DISPLAY_H: u32 = 1080;
pub const DISPLAY_NAME: &str = "Roost Test Pattern";

/// Draws frame `index` of the pattern at `out`'s size: warm diagonal bands drifting right, a bright block sweeping
/// across (so motion is obvious), and a strip of 16 boxes that count frames in binary (so a test can tell frames
/// apart and see they advance).
pub fn draw(out: &mut I420, index: u64, region: Option<(f64, f64, f64, f64)>) {
    let (w, h) = (out.width, out.height);
    // With one window shown, the pattern behaves as if the window's part of the display were cropped out.
    let (rx, ry, rw, rh) = region.unwrap_or((0.0, 0.0, DISPLAY_W as f64, DISPLAY_H as f64));
    let sx = rw / w as f64;
    let sy = rh / h as f64;
    let shift = (index * 6) as f64;
    for y in 0..h {
        let gy = ry + y as f64 * sy;
        for x in 0..w {
            let gx = rx + x as f64 * sx;
            let band = (((gx + gy + shift) / 96.0) as i64 & 1) as u8;
            out.y[y * w + x] = 60 + band * 50 + ((gy / DISPLAY_H as f64) * 60.0) as u8;
        }
    }
    // The sweeping block.
    let bx = ((index * 12) % DISPLAY_W as u64) as f64;
    fill(out, (bx - rx) / sx, (400.0 - ry) / sy, 160.0 / sx, 160.0 / sy, 235);
    // The frame counter.
    for bit in 0..16 {
        let on = (index >> bit) & 1 == 1;
        fill(out, (40.0 + bit as f64 * 40.0 - rx) / sx, (40.0 - ry) / sy, 32.0 / sx, 32.0 / sy, if on { 235 } else { 16 });
    }
    // Warm chroma: orange-ish everywhere, so a decoded frame is visibly colourful.
    let cw = out.chroma_width();
    for cy in 0..h.div_ceil(2) {
        for cx in 0..cw {
            out.u[cy * cw + cx] = 100 + ((cx * 40 / cw.max(1)) as u8);
            out.v[cy * cw + cx] = 170 - ((cy * 30 / h.div_ceil(2).max(1)) as u8);
        }
    }
}

/// A page to show instead of the pattern.
pub struct Page { bgra: Vec<u8>, w: usize, h: usize, reading: f64, view: Vec<u8>, conv: Converter }

impl Page {
    /// What the environment asks for, if it does.
    pub fn asked() -> Option<Self> {
        let path = std::env::var_os("ROOST_SYNTHETIC_PAGE")?;
        match Self::open(Path::new(&path), std::env::var("ROOST_SYNTHETIC_READING").ok().and_then(|s| s.parse().ok()).unwrap_or(0.0)) {
            Ok(p) => Some(p),
            Err(e) => { crate::warn!("ROOST_SYNTHETIC_PAGE: {e}"); None }
        }
    }

    pub fn open(path: &Path, reading: f64) -> Result<Self, String> {
        let mut d = png::Decoder::new(std::fs::File::open(path).map_err(|e| e.to_string())?);
        d.set_transformations(png::Transformations::normalize_to_color8());
        let mut r = d.read_info().map_err(|e| e.to_string())?;
        let mut data = vec![0; r.output_buffer_size()];
        let i = r.next_frame(&mut data).map_err(|e| e.to_string())?;
        let (w, h, n) = (i.width as usize, i.height as usize, i.color_type.samples());
        if w < DISPLAY_W as usize || h == 0 { return Err(format!("{w} wide: {DISPLAY_W} is the least")); }
        let bgra = data[..i.buffer_size()].chunks_exact(n).flat_map(|p| if n < 3 { [p[0], p[0], p[0], 255] } else { [p[2], p[1], p[0], 255] }).collect();
        Ok(Self { bgra, w, h, reading, view: Vec::new(), conv: Converter::default() })
    }

    /// How far down the page has gone after `t`, in rows.
    pub fn at(&self, t: Duration) -> usize {
        if self.reading <= 0.0 { return 0; }
        let (t, whole) = (t.as_secs_f64(), self.reading + 3.0);
        let (round, s) = ((t / whole).floor(), t % whole - self.reading);
        // (900 rows a flick, half of them in its first 0.2 s.)
        (0..3).map(|k| 900.0 * (round + 1.0 - (-(s - k as f64).max(0.0) * 3.5).exp())).sum::<f64>().round() as usize
    }

    /// The page from row `at` on (it begins again after its end), at `out`'s size.
    pub fn draw(&mut self, out: &mut I420, at: usize, region: Option<(f64, f64, f64, f64)>) {
        let (x, y, w, h) = region.unwrap_or((0.0, 0.0, DISPLAY_W as f64, DISPLAY_H as f64));
        let (x, y, w, h) = (x as usize, y as usize, w as usize, h as usize);
        self.view.clear();
        for r in 0..h { self.view.extend_from_slice(&self.bgra[((at + y + r) % self.h * self.w + x) * 4..][..w * 4]); }
        let (ow, oh) = (out.width, out.height);
        self.conv.convert(&Bgra { width: w, height: h, stride: w * 4, data: &self.view }, ow, oh, out);
    }
}

fn fill(out: &mut I420, x: f64, y: f64, w: f64, h: f64, luma: u8) {
    let (x0, y0) = (x.max(0.0) as usize, y.max(0.0) as usize);
    let (x1, y1) = (((x + w).max(0.0) as usize).min(out.width), ((y + h).max(0.0) as usize).min(out.height));
    for yy in y0..y1 { for xx in x0..x1 { out.y[yy * out.width + xx] = luma; } }
}

/// A 440 Hz tone with a gentle once-a-second pulse, as interleaved 48 kHz stereo floats.
pub struct Tone { phase: f64, sample: u64 }

impl Default for Tone { fn default() -> Self { Self { phase: 0.0, sample: 0 } } }

impl Tone {
    pub fn next(&mut self, frames: usize) -> Vec<f32> {
        let mut out = Vec::with_capacity(frames * 2);
        for _ in 0..frames {
            let pulse = if (self.sample / 24_000) % 2 == 0 { 0.25 } else { 0.12 };
            let v = (self.phase.sin() * pulse) as f32;
            out.push(v);
            out.push(v);
            self.phase += 2.0 * std::f64::consts::PI * 440.0 / 48_000.0;
            if self.phase > 2.0 * std::f64::consts::PI { self.phase -= 2.0 * std::f64::consts::PI; }
            self.sample += 1;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_differ_and_the_counter_counts() {
        let (mut a, mut b) = (I420::new(640, 360), I420::new(640, 360));
        draw(&mut a, 1, None);
        draw(&mut b, 2, None);
        assert_ne!(a.y, b.y);
        // Bit 0 box at (40,40) in a 1920-wide display, i.e. (13,13) at 640 wide: on for frame 1, off for frame 2.
        assert_eq!(a.y[13 * 640 + 14], 235);
        assert_eq!(b.y[13 * 640 + 14], 16);
    }

    #[test]
    fn a_page_is_read_and_flicked_on() {
        let path = std::env::temp_dir().join(format!("roost-page-{}.png", std::process::id()));
        let (w, h) = (DISPLAY_W as usize, 1500usize);
        let mut e = png::Encoder::new(std::fs::File::create(&path).unwrap(), w as u32, h as u32);
        e.set_color(png::ColorType::Rgb);
        // Each row as light as it is far down.
        let rows: Vec<u8> = (0..h).flat_map(|y| std::iter::repeat_n((y * 255 / h) as u8, w * 3)).collect();
        e.write_header().unwrap().write_image_data(&rows).unwrap();
        let mut p = Page::open(&path, 8.0).unwrap();
        std::fs::remove_file(&path).unwrap();
        let at = |s: f64| p.at(Duration::from_secs_f64(s));
        assert_eq!((at(0.0), at(7.9)), (0, 0));
        assert!(at(8.1) > 200 && at(8.2) > at(8.1) && at(10.9) > 2500);
        // The next round goes on from where this one ended, but for what the last flick had left.
        assert_eq!((at(11.0), at(18.9)), (2700, 2700));
        let mut out = I420::new(640, 360);
        p.draw(&mut out, 0, None);
        let top = out.y[0];
        p.draw(&mut out, 750, None);
        assert!(out.y[0] > top + 90, "{top} {}", out.y[0]);
        assert!(out.y[640 * 359] < out.y[0], "it begins again after its end");
        assert_eq!(Page::open(Path::new("/no/such.png"), 0.0).err().is_some(), true);
    }

    #[test]
    fn tone_is_stereo_and_bounded() {
        let s = Tone::default().next(960);
        assert_eq!(s.len(), 1920);
        assert!(s.iter().all(|v| v.abs() <= 0.25));
        assert!(s.iter().any(|v| v.abs() > 0.2));
    }
}
