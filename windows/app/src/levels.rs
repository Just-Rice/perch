//! What the PC's sound outputs were at before Roost turned them down (speakers.json), until each is put back. One that goes away
//! while it is down, as headphones switched off do, stays in here until it is there again. It used to be forgotten in the
//! next silent session, or noted as silent then, and was silent for good.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Levels { file: PathBuf, was: BTreeMap<String, f64>, changed: bool }

impl Levels {
    pub fn read(file: &Path) -> Self {
        let was = std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file: file.into(), was, changed: false }
    }

    /// An output about to be turned down, at `now`: what it is to be put back to. Silent, and noted from before: that.
    pub fn down(&mut self, id: &str, now: f32) -> f32 {
        if let Some(was) = self.noted(id) { if now < 0.005 { return was; } }
        self.was.insert(id.into(), now as f64);
        self.changed = true;
        now
    }

    pub fn noted(&self, id: &str) -> Option<f32> { self.was.get(id).map(|w| w.clamp(0.0, 1.0) as f32) }

    pub fn put_back(&mut self, id: &str) { self.changed |= self.was.remove(id).is_some(); }

    pub fn is_empty(&self) -> bool { self.was.is_empty() }

    pub fn save(&mut self) -> std::io::Result<()> {
        if !std::mem::take(&mut self.changed) { return Ok(()); }
        if self.was.is_empty() { return match std::fs::remove_file(&self.file) { Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e), _ => Ok(()) }; }
        if let Some(d) = self.file.parent() { std::fs::create_dir_all(d)?; }
        std::fs::write(&self.file, serde_json::to_vec(&self.was)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headphones_switched_off_while_silent_get_their_level_back() {
        let dir = std::env::temp_dir().join(format!("roost-levels-{}", std::process::id()));
        let file = dir.join("speakers.json");
        let open = || Levels::read(&file);
        // A silent session with both; the headphones go off in it, and only the speakers can be put back.
        let mut l = open();
        assert_eq!((l.down("speakers", 0.5), l.down("headphones", 0.8)), (0.5, 0.8));
        l.save().unwrap();
        let mut l = open();
        l.put_back("speakers");
        l.save().unwrap();
        // Another silent session without them.
        let mut l = open();
        l.down("speakers", 0.6);
        l.save().unwrap();
        // They are there again in it, silent as they were left.
        let mut l = open();
        assert_eq!(l.down("headphones", 0.0), 0.8_f64 as f32);
        for id in ["speakers", "headphones"] { l.put_back(id); }
        l.save().unwrap();
        assert!(open().is_empty() && !file.exists());
        // Turned up by hand meanwhile: that counts.
        let mut l = open();
        l.down("headphones", 0.8);
        assert_eq!(l.down("headphones", 0.3), 0.3);
        assert_eq!(l.noted("headphones"), Some(0.3));
        let _ = std::fs::remove_dir_all(dir);
    }
}
