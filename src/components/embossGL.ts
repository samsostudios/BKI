const vertex = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
    gl_Position = vec4(a_position, 0., 1.);
    v_uv = vec2(a_position.x * .5 + .5, .5 - a_position.y * .5);
}`;
const fragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform sampler2D u_mask;
uniform vec2 u_step;
uniform vec2 u_aspect;
uniform vec3 u_light;
uniform vec3 u_surface;
uniform float u_depth;
uniform float u_strength;
uniform float u_transparent;

float alphaAt(vec2 p) { return texture2D(u_mask, p).a; }
float heightAt(vec2 p) {
    vec2 x = vec2(u_step.x * .7, 0.);
    vec2 y = vec2(0., u_step.y * .7);
    return alphaAt(p) * .28 + .12 * (
        alphaAt(p+x) + alphaAt(p-x) + alphaAt(p+y) + alphaAt(p-y)) + .06 * (
        alphaAt(p+x+y) + alphaAt(p-x+y) + alphaAt(p+x-y) + alphaAt(p-x-y));
}
void main() {
    vec2 x = vec2(u_step.x * .62, 0.);
    vec2 y = vec2(0., u_step.y * .62);
    float dx = heightAt(v_uv+x) - heightAt(v_uv-x);
    float dy = heightAt(v_uv+y) - heightAt(v_uv-y);
    vec3 n = normalize(vec3(-dx * u_depth, -dy * u_depth, 1.));
    vec2 p = (v_uv - .5) * 2. * u_aspect;
    vec3 l = normalize(vec3(u_light.xy - p, u_light.z));
    // Subtract the flat-surface lighting so large background areas keep their color.
    float shade = clamp((dot(n,l) - l.z) * u_strength, -.9, .9);
    vec3 edge = shade < 0. ? vec3(0.) : vec3(1.);
    float amount = abs(shade);
    if (u_transparent > .5) {
        gl_FragColor = vec4(edge, amount);
    } else {
        gl_FragColor = vec4(mix(u_surface, edge, amount), 1.);
    }
}`;

function shader(gl: WebGLRenderingContext, type: number, code: string) {
  const s = gl.createShader(type);
  if (!s) throw new Error('Could not create shader');
  gl.shaderSource(s, code);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const detail = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(detail || 'Shader compilation failed');
  }
  return s;
}

const selector = '[data-emboss]';
const active = new Map<HTMLElement, Emboss>();
type Light = 'fixed' | 'pointer' | 'orbit';

function number(value: string | undefined, fallback: number, min: number, max: number) {
  const n = value?.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

class Emboss {
  private readonly canvas = document.createElement('canvas');
  private readonly mask = document.createElement('canvas');
  private readonly logo: HTMLImageElement;
  private readonly motion: Light;
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly startTime = performance.now();
  private frame = 0;
  private visible = true;
  private destroyed = false;
  private pointer: { x: number; y: number } | null = null;
  private image: HTMLImageElement | null = null;
  private source = '';
  private maskDirty = true;
  private rendered = false;
  private observer?: ResizeObserver;
  private intersection?: IntersectionObserver;
  private gl: WebGLRenderingContext | null = null;
  private maskContext: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private buffer: WebGLBuffer | null = null;
  private texture: WebGLTexture | null = null;
  private shaders: WebGLShader[] = [];
  private uniforms: (WebGLUniformLocation | null)[] = [];
  private maxEdge = 0;
  private rgb = [0, 0, 0];
  private readonly overlay: boolean;
  private readonly sharp: boolean;
  private readonly bevel: number;
  private readonly relief: number;
  private readonly depth: number;
  private readonly strength: number;
  private readonly scale: number;
  private readonly lightX: number;
  private readonly lightY: number;
  private readonly elevation: number;
  private readonly period: number;
  private readonly logoOpacity: string;
  private readonly logoOpacityPriority: string;

  constructor(
    private readonly component: HTMLElement,
    logo: HTMLImageElement,
  ) {
    this.logo = logo;
    this.logoOpacity = logo.style.getPropertyValue('opacity');
    this.logoOpacityPriority = logo.style.getPropertyPriority('opacity');
    const d = component.dataset;
    this.motion =
      d.embossMotion === 'orbit' || d.embossMotion === 'fixed' ? d.embossMotion : 'pointer';
    this.sharp = d.embossQuality !== 'balanced';
    this.overlay = d.embossOverlay === 'true';
    this.relief = d.embossRelief === 'pressed' ? -1 : 1;
    this.bevel = number(d.embossBevel, 2, 0.5, 20);
    this.depth = number(d.embossDepth, 1.4, 0.1, 5);
    this.strength = number(d.embossStrength, 0.65, 0.05, 1.5);
    this.scale = number(d.embossScale, 62, 10, 95) / 100;
    this.lightX = number(d.embossLightX, -65, -150, 150) / 100;
    this.lightY = number(d.embossLightY, -70, -150, 150) / 100;
    this.elevation = number(d.embossElevation, 65, 8, 180) / 100;
    this.period = number(d.embossPeriod, 8, 2, 30);
  }

  start() {
    try {
      const c = this.canvas;
      c.setAttribute('aria-hidden', 'true');
      c.setAttribute('data-emboss-canvas', '');
      Object.assign(c.style, {
        display: 'block',
        position: 'absolute',
        inset: '0',
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        opacity: '0',
      });
      const gl = (this.gl = c.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: false,
        antialias: false,
      }));
      this.maskContext = this.mask.getContext('2d');
      if (!gl || !this.maskContext) return this.destroy();
      this.program = gl.createProgram();
      this.buffer = gl.createBuffer();
      this.texture = gl.createTexture();
      if (!this.program || !this.buffer || !this.texture) return this.destroy();
      this.shaders.push(shader(gl, gl.VERTEX_SHADER, vertex));
      this.shaders.push(shader(gl, gl.FRAGMENT_SHADER, fragment));
      this.shaders.forEach((s) => gl.attachShader(this.program!, s));
      gl.linkProgram(this.program);
      if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) return this.destroy();

      gl.useProgram(this.program);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW,
      );
      const pos = gl.getAttribLocation(this.program, 'a_position');
      gl.enableVertexAttribArray(pos);
      gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.uniforms = [
        'u_step',
        'u_aspect',
        'u_light',
        'u_surface',
        'u_depth',
        'u_strength',
        'u_transparent',
      ].map((name) => gl.getUniformLocation(this.program!, name));
      gl.uniform1i(gl.getUniformLocation(this.program, 'u_mask'), 0);
      this.maxEdge = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;

      const swatch = document.createElement('canvas');
      swatch.width = swatch.height = 1;
      const color = swatch.getContext('2d');
      if (!color) return this.destroy();
      color.fillStyle = '#23292B';
      if (this.component.dataset.embossSurface)
        color.fillStyle = this.component.dataset.embossSurface;
      color.fillRect(0, 0, 1, 1);
      this.rgb = Array.from(color.getImageData(0, 0, 1, 1).data.slice(0, 3), (v) => v / 255);

      this.component.append(c);
      c.addEventListener('webglcontextlost', this.destroy);
      this.component.addEventListener('pointermove', this.move);
      this.component.addEventListener('pointerleave', this.leave);
      this.component.addEventListener('touchstart', this.touch, { passive: true });
      this.component.addEventListener('touchmove', this.touch, { passive: true });
      this.component.addEventListener('touchend', this.resetLight, { passive: true });
      this.component.addEventListener('touchcancel', this.resetLight, { passive: true });
      this.logo.addEventListener('load', this.updateSource);
      this.reduced.addEventListener('change', this.motionChange);
      window.addEventListener('resize', this.onResize);
      if (typeof ResizeObserver !== 'undefined') {
        this.observer = new ResizeObserver(this.onResize);
        this.observer.observe(this.component);
      }
      if (typeof IntersectionObserver !== 'undefined') {
        this.intersection = new IntersectionObserver(([entry]) => {
          this.visible = entry.isIntersecting;
          if (this.visible) this.onResize();
          else {
            cancelAnimationFrame(this.frame);
            this.frame = 0;
          }
        });
        this.intersection.observe(this.component);
      }
      this.updateSource();
    } catch {
      this.destroy();
    }
  }

  private restoreLogo() {
    if (!this.rendered) return;
    this.rendered = false;
    if (this.logoOpacity)
      this.logo.style.setProperty('opacity', this.logoOpacity, this.logoOpacityPriority);
    else this.logo.style.removeProperty('opacity');
    this.canvas.style.opacity = '0';
  }

  private updateSource = () => {
    const src = this.logo.currentSrc || this.logo.src;
    if (this.destroyed || !src || src === this.source) return;
    this.source = src;
    this.restoreLogo();
    if (this.image) this.image.onload = this.image.onerror = null;
    const image = (this.image = new Image());
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      this.maskDirty = true;
      this.schedule();
    };
    image.onerror = () => this.restoreLogo();
    image.src = src;
  };

  private onResize = () => {
    this.updateSource();
    this.schedule();
  };

  private motionChange = () => {
    if (this.motion === 'orbit') this.schedule();
  };

  private move = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') this.track(event);
  };

  // Passive touch events leave scrolling and pinch zoom under browser control.
  private touch = (event: TouchEvent) => {
    if (event.touches.length !== 1) return this.resetLight();
    this.track(event.touches[0]);
  };

  private track = (event: PointerEvent | Touch) => {
    if (this.motion !== 'pointer') return;
    const box = this.component.getBoundingClientRect();
    if (!box.width || !box.height) return;
    this.pointer = {
      x: ((event.clientX - box.left) * 2) / box.width - 1,
      y: ((event.clientY - box.top) * 2) / box.height - 1,
    };
    this.schedule();
  };

  private leave = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') this.resetLight();
  };

  private resetLight = () => {
    if (!this.pointer) return;
    this.pointer = null;
    this.schedule();
  };

  private schedule = () => {
    if (!this.frame && this.visible && !this.destroyed)
      this.frame = requestAnimationFrame(this.draw);
  };

  private draw = (now: number) => {
    this.frame = 0;
    const { gl, canvas, image, mask, maskContext } = this;
    if (
      this.destroyed ||
      !gl ||
      gl.isContextLost() ||
      !image?.complete ||
      !image.naturalWidth ||
      !maskContext
    )
      return;
    const wCss = canvas.clientWidth,
      hCss = canvas.clientHeight;
    if (!wCss || !hCss) return;
    const dpr = window.devicePixelRatio || 1;
    const edge = Math.min(this.sharp ? 2400 : 1200, this.maxEdge);
    const pixels = this.sharp ? 3200000 : 1450000;
    const ratio = Math.min(
      this.sharp ? Math.max(2, dpr) : Math.min(dpr, 1.5),
      edge / Math.max(wCss, hCss),
      Math.sqrt(pixels / (wCss * hCss)),
    );
    const w = Math.max(1, Math.floor(wCss * ratio)),
      h = Math.max(1, Math.floor(hCss * ratio));
    if (this.maskDirty || w !== canvas.width || h !== canvas.height) {
      canvas.width = mask.width = w;
      canvas.height = mask.height = h;
      const fit = this.scale * Math.min(w / image.naturalWidth, h / image.naturalHeight);
      const iw = image.naturalWidth * fit,
        ih = image.naturalHeight * fit;
      maskContext.drawImage(image, (w - iw) / 2, (h - ih) / 2, iw, ih);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask);
        if (gl.getError() !== gl.NO_ERROR) return this.destroy();
      } catch {
        return this.destroy();
      }
      this.maskDirty = false;
      gl.viewport(0, 0, w, h);
    }
    let lx = this.lightX,
      ly = this.lightY;
    if (this.motion === 'pointer' && this.pointer) ({ x: lx, y: ly } = this.pointer);
    if (this.motion === 'orbit' && !this.reduced.matches) {
      const phase = ((now - this.startTime) / (1000 * this.period)) * Math.PI * 2 - Math.PI * 0.72;
      lx = Math.cos(phase) * 1.2;
      ly = Math.sin(phase) * 1.2;
    }
    const [step, aspect, light, surface, depth, strength, transparent] = this.uniforms;
    const short = Math.min(w, h);
    gl.uniform2f(
      step,
      Math.max(0.75, this.bevel * ratio) / w,
      Math.max(0.75, this.bevel * ratio) / h,
    );
    gl.uniform2f(aspect, w / short, h / short);
    gl.uniform3f(light, (lx * w) / short, (ly * h) / short, this.elevation);
    gl.uniform3f(surface, this.rgb[0], this.rgb[1], this.rgb[2]);
    gl.uniform1f(depth, this.depth * this.relief);
    gl.uniform1f(strength, this.strength);
    gl.uniform1f(transparent, this.overlay ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (!this.rendered) {
      this.rendered = true;
      this.logo.style.setProperty('opacity', '0', 'important');
      canvas.style.opacity = '1';
    }
    if (this.motion === 'orbit' && !this.reduced.matches) this.schedule();
  };

  destroy = () => {
    if (this.destroyed) return;
    this.destroyed = true;
    this.restoreLogo();
    cancelAnimationFrame(this.frame);
    this.observer?.disconnect();
    this.intersection?.disconnect();
    this.logo.removeEventListener('load', this.updateSource);
    this.reduced.removeEventListener('change', this.motionChange);
    window.removeEventListener('resize', this.onResize);
    this.component.removeEventListener('pointermove', this.move);
    this.component.removeEventListener('pointerleave', this.leave);
    this.component.removeEventListener('touchstart', this.touch);
    this.component.removeEventListener('touchmove', this.touch);
    this.component.removeEventListener('touchend', this.resetLight);
    this.component.removeEventListener('touchcancel', this.resetLight);
    this.canvas.removeEventListener('webglcontextlost', this.destroy);
    this.canvas.remove();
    if (this.image) this.image.onload = this.image.onerror = null;
    const { gl } = this;
    if (gl) {
      gl.deleteTexture(this.texture);
      gl.deleteBuffer(this.buffer);
      gl.deleteProgram(this.program);
      this.shaders.forEach((s) => gl.deleteShader(s));
    }
    this.image = this.gl = null;
    active.delete(this.component);
  };
}

/** Initialize each matching wrapper once. Compatible with loadComponent's default export. */
export const emboss = (scope: ParentNode = document) => {
  const created: Emboss[] = [];
  const nodes = Array.from(scope.querySelectorAll<HTMLElement>(selector));
  if (scope instanceof HTMLElement && scope.matches(selector)) nodes.unshift(scope);
  for (const node of nodes) {
    if (active.has(node)) continue;
    const logo = node.querySelector<HTMLImageElement>('img[data-emboss-logo]');
    if (!logo) continue;
    const effect = new Emboss(node, logo);
    active.set(node, effect);
    created.push(effect);
    effect.start();
  }
  return () => created.forEach((e) => e.destroy());
};

/** Clean up before swapping a page or section out (e.g. a Barba transition). */
export const destroyEmboss = (scope?: ParentNode) => {
  for (const [node, effect] of active) {
    if (!scope || scope === node || scope.contains(node)) effect.destroy();
  }
};

export default emboss;
