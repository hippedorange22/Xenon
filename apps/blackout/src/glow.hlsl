cbuffer C : register(b0) { float t, L, lv, mu; float4 a, b, c, rp; };
struct V { float4 pos : SV_Position; float2 v : TEXCOORD0; };
V vs(uint i : SV_VertexID) { float2 p = float2(i == 2 ? 3 : -1, i == 1 ? 3 : -1); V o; o.pos = float4(p, 0, 1); o.v = float2(p.x * .5 + .5, .5 - p.y * .5); return o; }
float wave(float2 p, float s) { return sin(p.x * 1.7 + s) + sin(p.x * 1.1 - p.y * 1.9 - s * .7) + sin(p.y * 2.3 + p.x * .6 + s * .5); }
float sq(float x) { return x * x; }
float4 ps(V i) : SV_Target {
    float2 v = i.v, p = float2(v.x * 4., v.y);
    float2 q = p + .22 * float2(wave(p * 1.1, t * .50), wave(p.yx * 1.3 + 3., t * .42));
    float m = .5 + .5 * sin(q.x * 1.3 + wave(q * .8, t * .33) * .8), n = .5 + .5 * sin(q.y * 2.6 - q.x * .9 + t * .35);
    float3 k = lerp(lerp(a.rgb, b.rgb, smoothstep(.15, .85, m)), c.rgb, smoothstep(.55, 1., n) * .55);
    float lift = smoothstep(.15, 1.15, v.y + .16 * wave(float2(p.x, 0.), t * .45));
    float e = (.08 + .31 * lift * (.62 + .75 * lv)) * mu;
    float3 o = float3(.016, .030, .024) + k * e;
    float d = distance(p, float2(3.758, .704)), R = L * 5.2;
    float in_ = 1. - smoothstep(R - .55, R, d);
    float3 night = k * .075 * lift * mu * (.6 + .6 * lv);
    o = lerp(night, o, in_);
    float go = L * (1. - L) * 4.;
    o += float3(1., .74, .42) * exp(-sq((d - R + .22) * 4.5)) * go * .30;
    float rd = distance(p, float2(rp.x * 4., rp.y));
    o += (k * .5 + .25) * exp(-sq((rd - rp.z * 1.5) * 6.)) * max(0., 1. - rp.z) * .28 * lerp(.15, 1., in_);
    o += (frac(sin(dot(i.pos.xy, float2(12.9898, 78.233))) * 43758.5453) - .5) / 190. * step(.002, o.g);
    return float4(o, 1.);
}
