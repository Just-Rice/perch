// A picture that comes smaller than it is shown (a slow link), drawn larger with its edges kept. The browser enlarges a
// video by mixing the nearest pixels, which smears small type. Here each point weighs a ring of pixels around it too (a
// cubic with sharper sides than usual), and never goes past the four nearest, so no light or dark lines run along letters.
//
// Measured against the screen it came from (a page of 13 to 16 px type and one of code, H.264, December 2026), likeness
// (SSIM) as the browser draws it -> as here, shown 1920 wide: 1600 wide 0.82 -> 0.88, 1280 0.74 -> 0.81, 960 0.63 -> 0.69.
// So one 1280 wide looks as good as one 1600 wide did, for no more bits.
//
// A WebGL canvas over the video, painted for every picture the video shows. The canvas reaches the screen up to a frame later
// than the video would, so it is only there while the picture is well smaller than its place: on a good link it isn't.
import { pictureRect } from './coords.js';

export const WORTH = 1.25;      // shown at least this much larger than it came: less isn't worth a frame's wait
export const MOST_EDGE = 2560;  // the canvas's longest edge at most (the browser enlarges the rest): a weak GPU has to keep up
export const SLOW_MS = 6;       // the page's own share of a picture, on average: a browser that takes longer goes without
const TRIED = 30;               // ... over so many pictures
const SETTLE_MS = 150;

const VERTEX = 'attribute vec2 p;varying vec2 v;void main(){v=vec2(p.x+1.,1.-p.y)*.5;gl_Position=vec4(p,0.,1.);}';
// k: how sharp the sides are (0.5 is the usual Catmull-Rom). The four nearest are read one by one; those beside them two at a
// time, by a read between them that the GPU mixes; the corners, next to nothing, are left out. Eight reads, not 16.
const FRAGMENT = `precision highp float;varying vec2 v;uniform sampler2D t;uniform vec2 s;const float k=1.1;
vec4 w(float f){float a=-k,d=1.+f,e=1.-f,g=2.-f;
return vec4(((a*d-5.*a)*d+8.*a)*d-4.*a,((a+2.)*f-(a+3.))*f*f+1.,((a+2.)*e-(a+3.))*e*e+1.,((a*g-5.*a)*g+8.*a)*g-4.*a);}
void main(){vec2 p=v*s-.5,f=fract(p),d=1./s,o=(floor(p)+.5)*d;vec4 x=w(f.x),y=w(f.y);
vec3 a=texture2D(t,o).rgb,b=texture2D(t,o+vec2(d.x,0.)).rgb,c=texture2D(t,o+vec2(0.,d.y)).rgb,e=texture2D(t,o+d).rgb;
float X=x.y+x.z,Y=y.y+y.z,mx=o.x+d.x*x.z/X,my=o.y+d.y*y.z/Y;
vec3 q=(a*x.y+b*x.z)*y.y+(c*x.y+e*x.z)*y.z
+X*(y.x*texture2D(t,vec2(mx,o.y-d.y)).rgb+y.w*texture2D(t,vec2(mx,o.y+2.*d.y)).rgb)
+Y*(x.x*texture2D(t,vec2(o.x-d.x,my)).rgb+x.w*texture2D(t,vec2(o.x+2.*d.x,my)).rgb);
gl_FragColor=vec4(clamp(q/(1.-(x.x+x.w)*(y.x+y.w)),min(min(a,b),min(c,e)),max(max(a,b),max(c,e))),1.);}`;

// Where the canvas goes and how many pixels it has, or null when the picture is better left to the browser. `box`: the
// element the picture is in, CSS pixels; `zoom`: how much the person zoomed in on it; `ratio`: devicePixelRatio.
export function sharpSize({ width, height, vw, vh, shape, pan, zoom = 1, ratio = 1 }) {
  if (!(width > 0 && height > 0 && vw > 0 && vh > 0)) return null;
  const r = pictureRect(width, height, vw, vh, shape, pan), px = ratio * zoom;
  const fit = Math.min(1, MOST_EDGE / (Math.max(r.width, r.height) * px));
  const w = Math.round(r.width * px * fit), h = Math.round(r.height * px * fit);
  if (Math.max(w / vw, h / vh) < WORTH) return null;
  // (On whole device pixels, or the browser would mix them all once more.)
  const on = v => Math.round(v * ratio) / ratio;
  return { x: on(r.x), y: on(r.y), width: on(r.width), height: on(r.height), w, h };
}

export class Sharper {
  // picture(): what sharpSize takes, but for the video's own size; wanted(): the setting. `software`: also without a GPU (tests).
  constructor({ video, picture, wanted = () => true, log = () => {}, software = false, now = () => performance.now() }) {
    Object.assign(this, { video, picture, wanted, log, software, now });
    this.on = false;
    this.failed = typeof video.requestVideoFrameCallback !== 'function';
  }

  // Again whenever the picture's size, shape or place on the page changes, or the setting.
  update() {
    const v = this.video;
    const at = this.failed || !this.wanted() ? null : sharpSize({ ...this.picture(), vw: v.videoWidth, vh: v.videoHeight });
    if (!at || !this._ready()) return this._off();
    const s = this.canvas.style;
    s.left = `${at.x}px`; s.top = `${at.y}px`; s.width = `${at.width}px`; s.height = `${at.height}px`;
    const same = this.canvas.width === at.w && this.canvas.height === at.h;
    if (same && this.on) return true; // (only moved: a picture that fills the screen slides along with the pointer)
    if (!same) { this.canvas.width = at.w; this.canvas.height = at.h; }
    this.on = true;
    this._paint(); // (the picture that is there now: the next one may be a while)
    this._ask();
    return this.on;
  }

  // The same once a pinch has settled: a new canvas for every step of it would be a lot of work.
  soon() { clearTimeout(this.timer); this.timer = setTimeout(() => this.update(), SETTLE_MS); }

  _ask() { this.asked ??= this.video.requestVideoFrameCallback(() => { this.asked = null; if (this.on) { this._paint(); this._ask(); } }); }

  _paint() {
    const { gl, video: v } = this;
    if (!this.on || v.readyState < 2 || !v.videoWidth) return;
    const from = this.now();
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
    } catch (e) { return this._fail(e.message); }
    gl.uniform2f(this.size, v.videoWidth, v.videoHeight);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.canvas.hidden = false;
    this.took = (this.took ?? 0) + this.now() - from;
    if (++this.painted < TRIED) return;
    if (this.took / this.painted > SLOW_MS) return this._fail(`${(this.took / this.painted).toFixed(1)} ms a picture`);
    this.took = this.painted = 0;
  }

  // The canvas and its program, made the first time they are needed.
  _ready() {
    if (this.gl) return true;
    const canvas = document.createElement('canvas');
    // (Without a GPU the browser would work every point out on the processor.)
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, failIfMajorPerformanceCaveat: !this.software });
    if (!gl) return this._fail('no WebGL here');
    const program = gl.createProgram();
    for (const [type, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return this._fail(gl.getProgramInfoLog(program) || 'the program was refused');
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const p = gl.getAttribLocation(program, 'p');
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    for (const size of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, size, gl.LINEAR);
    this.size = gl.getUniformLocation(program, 's');
    canvas.addEventListener('webglcontextlost', () => this._fail('the GPU let go of it'));
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    canvas.style.position = 'absolute';
    canvas.style.pointerEvents = 'none';
    this.video.after(canvas); // (the pointer, when the page draws it, stays on top)
    this.painted = 0;
    Object.assign(this, { canvas, gl });
    return true;
  }

  _off() {
    this.on = false;
    if (this.asked != null) { this.video.cancelVideoFrameCallback(this.asked); this.asked = null; }
    if (this.canvas) this.canvas.hidden = true;
    return false;
  }

  // The browser draws the video as ever from here on.
  _fail(why) {
    if (!this.failed) this.log(`pictures are not sharpened: ${why}`);
    this.failed = true;
    this.remove();
    return false;
  }

  remove() {
    clearTimeout(this.timer);
    this._off();
    this.canvas?.remove();
    const gl = this.gl;
    this.canvas = this.gl = null;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
