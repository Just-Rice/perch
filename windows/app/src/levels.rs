//! The PC's sound outputs turned down while someone is connected ("PC speakers"), and each put back to what it was at.
//! speakers.json holds what isn't put back yet: a PC switched off in the middle, or headphones switched off meanwhile, would
//! otherwise stay silent for good. It also says what Roost set each to: at another level now, a person changed it, and that counts.
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;

/// An output's volume control. `set` is false when it is gone.
pub trait Control { fn get(&self) -> Option<f32>; fn set(&self, to: f32) -> bool; }

/// What it was at, and what Roost set it to (not noted until 0.3.31). In the file: [0.8, 0.4], or 0.8.
#[derive(Clone, Copy)]
struct Noted { was: f32, set: Option<f32> }

/// Windows rounds to the steps an output has.
const SAME: f32 = 0.03;

impl Noted {
    /// What to put it back to, when it is at `now`: nothing if that isn't what Roost left it at.
    fn back(&self, now: f32) -> Option<f32> {
        self.set.is_none_or(|set| (now - set).abs() < SAME).then_some(self.was.clamp(0.0, 1.0))
    }
}

type Note = BTreeMap<String, Noted>;

fn read(file: &Path) -> Note {
    let Some(Value::Object(m)) = std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()) else { return Note::new() };
    let level = |v: &Value| v.as_f64().map(|v| v as f32);
    m.iter().filter_map(|(id, v)| Some((id.clone(), match v {
        Value::Array(a) => Noted { was: level(a.first()?)?, set: level(a.get(1)?) },
        v => Noted { was: level(v)?, set: None },
    }))).collect()
}

fn save(file: &Path, note: &Note) {
    let done = if note.is_empty() { match std::fs::remove_file(file) { Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e), _ => Ok(()) } }
        else { file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| {
            let m: serde_json::Map<String, Value> = note.iter().map(|(id, n)| (id.clone(), json!([n.was, n.set]))).collect();
            std::fs::write(file, Value::Object(m).to_string())
        }) };
    if let Err(e) = done { warn!("the PC's volume could not be noted: {e}"); }
}

/// The outputs turned down now, and what each was at. Every one of them when silent, not only the one in use: headphones pulled
/// out would otherwise let the sound out of the speakers.
pub struct Speakers<C> { level: f32, down: Vec<(String, C, f32)> }

impl<C: Control> Speakers<C> {
    pub const fn new() -> Self { Self { level: 1.0, down: Vec::new() } }

    pub fn is_down(&self) -> bool { self.level < 0.999 }

    pub fn level(&self) -> f32 { self.level }

    /// 0 (silent) to 1 (as they were). `outputs(true)`: the default one only. Again with the same level: for those plugged in since.
    pub fn turn(&mut self, level: f32, outputs: impl Fn(bool) -> Vec<(String, C)>, file: &Path) {
        let level = level.clamp(0.0, 1.0);
        if level >= 0.999 {
            self.level = 1.0;
            if self.down.is_empty() { return; }
            // (One that is gone stays in the note: recover().)
            let mut note = read(file);
            for (id, c, was) in self.down.drain(..) { if c.set(was) { note.remove(&id); } }
            return save(file, &note);
        }
        let changed = level != self.level;
        self.level = level;
        let wanted = outputs(level > 0.0);
        let mut note: Option<Note> = None;
        // Back to how they were: those no longer meant (from silent to only quieter, or another is the default now).
        self.down.retain(|(id, c, was)| {
            let keep = level <= 0.0 || wanted.iter().any(|w| w.0 == *id);
            if !keep && c.set(*was) { note.get_or_insert_with(|| read(file)).remove(id); }
            keep
        });
        for (id, c) in wanted {
            // One seen before may have been unplugged and back: the new control is the one that works.
            if let Some(d) = self.down.iter_mut().find(|d| d.0 == id) { d.1 = c; continue; }
            let now = c.get().unwrap_or(1.0);
            let note = note.get_or_insert_with(|| read(file));
            let was = note.get(&id).and_then(|n| n.back(now)).unwrap_or(now);
            self.down.push((id, c, was));
        }
        // Written down before it's done: Windows keeps the volume, so a PC switched off now would stay silent for good.
        if changed || note.is_some() {
            let mut note = note.unwrap_or_else(|| read(file));
            for (id, _, was) in &self.down { note.insert(id.clone(), Noted { was: *was, set: Some(was * level) }); }
            save(file, &note);
        }
        for (_, c, was) in &self.down { c.set(was * level); }
    }

    /// Outputs left turned down that are there (again): by a Roost that had no time to put them back, or gone when it did. Cheap
    /// while there are none, so it is asked now and then.
    pub fn recover(&self, outputs: impl Fn(bool) -> Vec<(String, C)>, file: &Path) {
        // (Silent, turn() takes them in.)
        if self.level <= 0.0 { return; }
        let mut note = read(file);
        if note.keys().all(|id| self.down.iter().any(|d| d.0 == *id)) { return; }
        let mut changed = false;
        for (id, c) in outputs(false) {
            if self.down.iter().any(|d| d.0 == id) { continue; }
            let (Some(n), Some(now)) = (note.get(&id), c.get()) else { continue };
            if n.back(now).is_none_or(|was| c.set(was)) { note.remove(&id); changed = true; }
        }
        if changed { save(file, &note); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::rc::Rc;

    /// A PC's outputs: the level of each, whether it is there (a control from before it went works no more), the first one there
    /// is the default.
    #[derive(Default)]
    struct Pc { outs: Vec<(&'static str, f32, bool, u32)> }
    struct Knob { pc: Rc<RefCell<Pc>>, i: usize, since: u32 }
    impl Control for Knob {
        fn get(&self) -> Option<f32> { let p = self.pc.borrow(); let o = p.outs[self.i]; (o.2 && o.3 == self.since).then_some(o.1) }
        fn set(&self, to: f32) -> bool { let mut p = self.pc.borrow_mut(); let o = &mut p.outs[self.i]; if !o.2 || o.3 != self.since { return false; } o.1 = to; true }
    }

    struct Test { pc: Rc<RefCell<Pc>>, s: Speakers<Knob>, file: PathBuf }
    impl Test {
        fn new(name: &str) -> Self {
            let file = std::env::temp_dir().join(format!("roost-levels-{}-{name}.json", std::process::id()));
            let _ = std::fs::remove_file(&file);
            Self { pc: Rc::new(RefCell::new(Pc { outs: vec![("headphones", 0.8, true, 0), ("speakers", 0.5, true, 0)] })), s: Speakers::new(), file }
        }
        fn outputs(pc: &Rc<RefCell<Pc>>) -> impl Fn(bool) -> Vec<(String, Knob)> + '_ {
            |one| pc.borrow().outs.iter().enumerate().filter(|(_, o)| o.2).take(if one { 1 } else { 9 })
                .map(|(i, o)| (o.0.to_string(), Knob { pc: pc.clone(), i, since: o.3 })).collect()
        }
        fn turn(&mut self, level: f32) -> &mut Self { self.s.turn(level, Self::outputs(&self.pc), &self.file); self }
        /// Every so often: what the app does by itself.
        fn look(&mut self) -> &mut Self { if self.s.is_down() { let l = self.s.level(); self.turn(l); } self.s.recover(Self::outputs(&self.pc), &self.file); self }
        fn off(&mut self) -> &mut Self { self.pc.borrow_mut().outs[0].2 = false; self }
        fn on(&mut self) -> &mut Self { { let o = &mut self.pc.borrow_mut().outs[0]; o.2 = true; o.3 += 1; } self }
        fn by_hand(&mut self, to: f32) -> &mut Self { self.pc.borrow_mut().outs[0].1 = to; self }
        fn power_cut(&mut self) -> &mut Self { self.s = Speakers::new(); self }
        fn at(&self) -> (f32, f32) { let p = self.pc.borrow(); (p.outs[0].1, p.outs[1].1) }
        fn end(&self, headphones: f32) {
            let (a, b) = self.at();
            assert!((a - headphones).abs() < 0.001 && (b - 0.5).abs() < 0.001, "headphones {a}, speakers {b}");
            assert!(!self.file.exists(), "nothing is left to put back");
        }
    }

    #[test]
    fn every_output_is_as_it_was_whatever_comes_and_goes() {
        for level in [0.0, 0.5] {
            let t = || Test::new(&format!("a{level}"));
            t().turn(level).look().turn(1.0).end(0.8);
            // Off and on again in it, several times.
            t().turn(level).off().look().on().look().off().look().on().look().turn(1.0).end(0.8);
            // Off in it, on after it; also at once, before anything looked.
            t().turn(level).off().look().turn(1.0).look().on().look().end(0.8);
            t().turn(level).off().turn(1.0).on().look().end(0.8);
            // Off in one, on in the next, of either kind.
            for next in [0.0, 0.5, 0.2] { t().turn(level).off().look().turn(1.0).turn(next).look().on().look().turn(1.0).look().end(0.8); }
            // From one to the other, with and without it there.
            for next in [0.0, 0.5, 0.2] {
                t().turn(level).turn(next).turn(level).turn(1.0).end(0.8);
                t().turn(level).off().turn(next).look().on().look().turn(1.0).look().end(0.8);
            }
            // A power cut, also while it is away.
            t().turn(level).power_cut().look().end(0.8);
            t().turn(level).off().power_cut().look().on().look().end(0.8);
            t().turn(level).power_cut().turn(level).look().turn(1.0).end(0.8);
            // Turned up by hand before Roost looked: that stays.
            t().turn(level).off().turn(1.0).on().by_hand(0.3).look().end(0.3);
            t().turn(level).power_cut().by_hand(0.7).look().end(0.7);
        }
    }

    #[test]
    fn it_is_silent_and_quieter_when_asked() {
        let mut t = Test::new("b");
        assert_eq!(t.turn(0.0).at(), (0.0, 0.0));
        assert_eq!(t.turn(0.5).at(), (0.4, 0.5));
        // The speakers take over, as the default one.
        assert_eq!(t.off().look().at().1, 0.25);
        // Silent, and plugged in then: that one too.
        assert_eq!(t.turn(0.0).on().look().at(), (0.0, 0.0));
        t.turn(1.0).end(0.8);
    }

    #[test]
    fn a_note_from_before_is_still_read() {
        let mut t = Test::new("c");
        t.by_hand(0.0);
        std::fs::write(&t.file, r#"{"headphones":0.8}"#).unwrap();
        t.look().end(0.8);
    }
}
