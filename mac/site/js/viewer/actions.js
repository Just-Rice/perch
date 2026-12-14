// Everything the viewer can do, by name, for the search at the top of the Settings panel: type "paste", "sharp" or
// "frozen" and the action comes up. Each one presses an existing control (target: its element's id) or sets the
// picture quality, so the search does exactly what the buttons do. Pure functions only (tested in Node);
// viewer/viewer.js decides which are available (a control that is hidden, for a guest or on this device, isn't).
//
// words: other words people use for it, so "frozen" finds Refresh the picture. short: its name on a tile in the
// phone's sheet (glyph: a character to show there instead of the control's icon).
export const ACTIONS = [
  { id: 'keyboard', label: 'Open or close the keyboard', words: 'type typing soft on screen', target: 'tbKeyboard' },
  { id: 'keys', label: 'Special keys bar', short: 'Keys', glyph: '⌘', words: 'command cmd option alt control ctrl shift esc escape tab arrows', target: 'tbKeys' },
  { id: 'smooth', label: 'Picture: Smooth', words: 'quality motion fps frames fluid fast video', quality: 'smooth' },
  { id: 'balanced', label: 'Picture: Balanced', words: 'quality auto default', quality: 'balanced' },
  { id: 'sharp', label: 'Picture: Sharp', words: 'quality detail crisp text clear resolution', quality: 'sharp' },
  { id: 'sound', label: 'Sound on or off', short: 'Sound', words: 'mute unmute audio volume', target: 'tbSound' },
  { id: 'fullscreen', label: 'Full screen', short: 'Full screen', words: 'whole screen maximise maximize', target: 'tbFull' },
  { id: 'capture', label: 'Capture the mouse', words: 'pointer lock game mouse', target: 'tbCapture' },
  { id: 'stats', label: 'Connection details', short: 'Details', words: 'stats ping latency delay speed network bitrate', target: 'tbStats' },
  { id: 'displays', label: 'How the displays are arranged', short: 'Displays', words: 'monitor screens map second display', target: 'tbDisplayMap' },
  { id: 'refresh', label: 'Refresh the picture', short: 'Refresh', words: 'keyframe blurry frozen stuck broken glitch', target: 'optKeyframe' },
  { id: 'zoom', label: 'Zoom back out', short: 'Zoom out', words: 'zoom whole screen pinch reset', target: 'optZoom' },
  { id: 'fit', label: 'Fit this window to my screen', words: 'window resize', target: 'optFit' },
  { id: 'paste', label: 'Paste this device’s clipboard on the Mac', short: 'Paste', words: 'clipboard text send', target: 'optPaste' },
  { id: 'copy', label: 'Copy the Mac’s clipboard to this device', short: 'Copy', words: 'clipboard text get', target: 'optCopy' },
  { id: 'mic', label: 'Talk through your Mac', short: 'Talk', words: 'microphone voice speak call', target: 'optMic' },
  { id: 'forceQuit', label: 'Force Quit an app', short: 'Force Quit', words: 'frozen stuck hung not responding kill close app', target: 'optForceQuit' },
  { id: 'remap', label: 'Remap keys', words: 'keyboard ctrl command swap change key', target: 'optRemap' },
  { id: 'editKeys', label: 'Choose the keys bar’s keys', words: 'shortcuts buttons add own', target: 'optEditKeys' },
  { id: 'hideBar', label: 'Hide the toolbar', words: 'bar tuck away', target: 'tbHide' },
  { id: 'disconnect', label: 'Disconnect', words: 'leave quit end bye exit stop close session', target: 'tbBye' },
];

// The phone's sheet: big buttons for the everyday things, in this order (those not available here are left out).
export const TILES = ['keys', 'sound', 'paste', 'zoom', 'refresh', 'displays', 'fullscreen', 'stats', 'copy', 'mic', 'forceQuit'];

const words = s => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(Boolean);

// Every word typed starts some word of the text ("ref pic" finds "Refresh the picture"). Nothing typed matches all.
export function matches(query, text) {
  const want = words(query);
  if (!want.length) return true;
  const have = words(text);
  return want.every(w => have.some(h => h.startsWith(w)));
}

// The actions for what's typed, best first: a match in the label beats one only in the other words, and an earlier
// one beats a later one. available(action) says whether it can be used here and now.
export function searchActions(query, { available = () => true, list = ACTIONS, max = 6 } = {}) {
  if (!words(query).length) return [];
  const scored = [];
  list.forEach((a, i) => {
    if (!available(a) || !matches(query, `${a.label} ${a.words ?? ''}`)) return;
    scored.push({ a, inLabel: matches(query, a.label) ? 0 : 1, i });
  });
  scored.sort((x, y) => x.inLabel - y.inLabel || x.i - y.i);
  return scored.slice(0, max).map(s => s.a);
}
