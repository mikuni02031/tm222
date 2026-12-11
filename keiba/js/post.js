// 映像の仕上げ: 被写界深度（背景ボケ）・グロー・色調整・周辺減光
// 追加の描画パスを増やさないよう、不透明マテリアルのアルファにカメラからの距離を書き込み、
// 1枚のレンダーターゲット（ミップマップ付き）からまとめて処理する。
import * as THREE from '../../vendor/three.module.min.js';

const DEPTH_RANGE = 200;      // アルファ 1.0 が表す距離[m]

let patched = false;
export function patchDepthAlpha() {
  if (patched) return;
  patched = true;
  // すべての組み込みマテリアルの最後に入るチャンク。OPAQUE は不透明マテリアルにだけ定義される
  THREE.ShaderChunk.premultiplied_alpha_fragment +=
    `\n#ifdef OPAQUE\n\tgl_FragColor.a = clamp( ${(1 / DEPTH_RANGE).toFixed(5)} / gl_FragCoord.w, 0.0, 1.0 );\n#endif\n`;
}

export class Post {
  constructor(renderer) {
    this.renderer = renderer;
    this.ok = false;
    try {
      if (!renderer.capabilities.isWebGL2) return;
      const ext = renderer.extensions;
      const hdr = ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float');
      this.rt = new THREE.WebGLRenderTarget(8, 8, {
        type: hdr ? THREE.HalfFloatType : THREE.UnsignedByteType,
        samples: 4, depthBuffer: true, generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
      });
      this.u = {
        tDiffuse: { value: this.rt.texture }, uRes: { value: new THREE.Vector2(8, 8) },
        uFocus: { value: 20 }, uDof: { value: 1 }, uMaxR: { value: 14 }, uGlow: { value: 1 },
        uVig: { value: 0.3 }, uSat: { value: 1.1 }, uTime: { value: 0 },
      };
      const mat = new THREE.ShaderMaterial({
        uniforms: this.u, depthTest: false, depthWrite: false,
        vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader: `
          uniform sampler2D tDiffuse; uniform vec2 uRes;
          uniform float uFocus, uDof, uMaxR, uGlow, uVig, uSat, uTime;
          varying vec2 vUv;
          float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
          void main(){
            vec4 c0 = texture2D(tDiffuse, vUv);
            float d = c0.a * ${DEPTH_RANGE.toFixed(1)};
            // ピント位置から離れるほどボケる（手前は控えめ）
            float coc = clamp((abs(d - uFocus) - uFocus * 0.2) / (uFocus * 1.15), 0.0, 1.0);
            if (d < uFocus) coc *= 0.55;
            float r = coc * uMaxR * uDof;
            vec3 col = c0.rgb;
            if (r > 0.6) {
              float lod = max(0.0, log2(r) - 1.0);
              vec3 acc = vec3(0.0); float ws = 0.0;
              for (int i = 0; i < 8; i++) {
                float a = float(i) * 2.39996 + 0.6;
                float rr = sqrt((float(i) + 0.5) / 8.0) * r;
                vec4 s = textureLod(tDiffuse, vUv + vec2(cos(a), sin(a)) * rr / uRes, lod);
                // 手前にある物が、奥のボケへにじみ出すぎないようにする
                float w = (s.a * ${DEPTH_RANGE.toFixed(1)} < d - max(1.5, d * 0.12)) ? 0.12 : 1.0;
                acc += s.rgb * w; ws += w;
              }
              col = mix(col, acc / ws, clamp(r / 1.6, 0.0, 1.0));
            }
            // 明るい部分のにじみ
            vec3 g1 = textureLod(tDiffuse, vUv, 4.0).rgb, g2 = textureLod(tDiffuse, vUv, 6.0).rgb;
            col += (max(g1 - 1.0, 0.0) * 0.45 + max(g2 - 0.7, 0.0) * 0.22) * uGlow;
            float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
            col = mix(vec3(l), col, uSat);
            gl_FragColor = vec4(col, 1.0);
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
            vec2 q = (vUv - 0.5) * vec2(1.0, 0.82);
            gl_FragColor.rgb *= mix(1.0 - uVig, 1.0, smoothstep(0.78, 0.22, length(q)));
            gl_FragColor.rgb += (hash(vUv * uRes + fract(uTime) * 61.0) - 0.5) * 0.014;
          }`,
      });
      this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
      this.quad.frustumCulled = false;
      this.qScene = new THREE.Scene(); this.qScene.add(this.quad);
      this.qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.ok = true;
    } catch (e) {
      this.ok = false;
    }
  }

  setSize(w, h) {
    if (!this.ok) return;
    w = Math.max(8, Math.floor(w)); h = Math.max(8, Math.floor(h));
    this.rt.setSize(w, h);
    this.u.uRes.value.set(w, h);
    this.u.uMaxR.value = h * 0.011;
  }

  // focus: ピントを合わせる距離[m]、dof: ボケの強さ 0..1
  render(scene, camera, focus, dof, time) {
    const r = this.renderer;
    r.setRenderTarget(this.rt);
    r.render(scene, camera);
    r.setRenderTarget(null);
    this.u.uFocus.value = Math.max(2, focus);
    this.u.uDof.value = dof;
    this.u.uTime.value = time;
    r.render(this.qScene, this.qCam);
  }

  dispose() { if (this.rt) this.rt.dispose(); }
}
