// Two passes. "soft" draws the light, which has no edges, at half size. "full" adds the glass
// clock and the volume bar at the display's own pixels, and dithers the dark gradients.
cbuffer C : register(b0) {
    float t, L, lv, mu, rg, bass, mid, high, arr, she, siz, vol, glow;
    float4 a, b, c, rp, acc, bar; // acc: colour and opacity, bar: scale x, scale y, offset y
    float4 z[8], sl[5];           // sl: from, to, how far, x
};
Texture2D<float4> t0 : register(t0); // soft light, and how lit it is there
Texture2D<float4> t1 : register(t1); // the colours
Texture2D<float> t2 : register(t2);  // digits as distances
SamplerState lin : register(s0);
struct V { float4 pos : SV_Position; float2 v : TEXCOORD0; };
V vs(uint i : SV_VertexID) { float2 p = float2(i == 2 ? 3 : -1, i == 1 ? 3 : -1); V o; o.pos = float4(p, 0, 1); o.v = float2(p.x * .5 + .5, .5 - p.y * .5); return o; }
float sq(float x) { return x * x; }
float wave(float2 p, float s) { return sin(p.x * 1.7 + s) + sin(p.x * 1.1 - p.y * 1.9 - s * .7) + sin(p.y * 2.3 + p.x * .6 + s * .5); }
// How much light each part of the sound gives. Without music the room's colours glow calmly.
float3 parts() { float e = glow * (1. - mu) * .30; return max(float3(bass, mid, high) * mu, e * float3(1., .9, .5)); }

float3 zone(float x) { x = saturate(x) * 7.; int i = min((int)x, 6); float w = smoothstep(0., 1., x - i); return lerp(z[i].rgb, z[i + 1].rgb, w); }
float3 pal(float2 p) {
    float2 q = p + .22 * float2(wave(p * 1.1, t * .50), wave(p.yx * 1.3 + 3., t * .42));
    float m = .5 + .5 * sin(q.x * 1.3 + wave(q * .8, t * .33) * .8), n = .5 + .5 * sin(q.y * 2.6 - q.x * .9 + t * .35);
    float3 k = lerp(lerp(a.rgb, b.rgb, smoothstep(.15, .85, m)), c.rgb, smoothstep(.55, 1., n) * .55);
    return lerp(k, zone((q.x * .55 + p.x * .45) / 4.), rg);
}
struct Soft { float4 light : SV_Target0; float4 hue : SV_Target1; };
Soft soft(V i) {
    float2 v = i.v, p = float2(v.x * 4., v.y);
    float3 k = pal(p);
    float act = max(mu, glow * .55), lift = smoothstep(.1, 1.2, v.y + .14 * wave(float2(p.x, 0.), t * .45));
    float3 o = float3(.013, .016, .018) + k * (.05 + .20 * lift * (.6 + .6 * lv)) * act;
    // Light from behind the lower edge: five wide pools, each breathing with its own part of the sound.
    float3 s = parts(), vis = 0.;
    float g[5] = { s.y, s.x, s.z * .6 + s.x * .5, s.x * .6 + s.y * .5, s.z * .7 + s.y * .4 }, up = 1. - v.y;
    for (int n = 0; n < 5; n++) {
        float x0 = (n + .5) / 5. + .09 * sin(t * .23 + n * 2.1);
        float pool = exp(-sq((v.x - x0) * (3.1 - .9 * g[n])) * 3.2);
        float3 kc = lerp(k, pal(float2(x0 * 4., .3 + n * .13)), .65);
        vis += kc * pool * (exp(-up / (.10 + .62 * g[n]) * 1.55) * (.16 + 1.05 * g[n]) + exp(-up * 13.) * .30 * (.3 + g[n]));
    }
    float R = L * 5.2, D = distance(p, float2(3.758, .704)), in_ = 1. - smoothstep(R - .55, R, D);
    o = lerp(k * .03 * lift * act, o, in_) + vis * act * lerp(.10, 1., in_);
    o += float3(1., .74, .42) * exp(-sq((D - R + .22) * 4.5)) * L * (1. - L) * 1.12;
    o += (k * .5 + .25) * exp(-sq((distance(p, float2(rp.x * 4., rp.y)) - rp.z * .9) * 7.)) * max(0., 1. - rp.z) * .26 * lerp(.15, 1., in_);
    Soft r; r.light = float4(o, in_); r.hue = float4(k, 1.); return r;
}

float tile(float g, float2 u) { return g < 0. ? -28. : (t2.SampleLevel(lin, float2((g + clamp(u.x, .003, .997)) / 11., u.y), 0) - .5) * 56.; }
float glyphs(float2 P) {
    float d = -60.;
    for (int i = 0; i < 5; i++) {
        float2 u = float2((P.x - sl[i].w) / (208. * siz), (P.y - 210.) / (240. * siz) + .5);
        if (u.x < 0. || u.x > 1. || u.y < 0. || u.y > 1.) continue;
        float e = tile(sl[i].y, u);
        if (sl[i].z < 1.) e = lerp(tile(sl[i].x, u), e, sl[i].z); // one shape melts into the other
        d = max(d, e);
    }
    return d * siz;
}
float4 full(V i) : SV_Target {
    float2 v = i.v, P = i.pos.xy;
    float4 l = t0.SampleLevel(lin, v, 0);
    float3 o = l.rgb;
    float in_ = l.a, act = max(mu, glow * .55), B = parts().x;
    [branch] if (P.x < 950. && P.y < 370.) {
        float thin = lerp(3.2, 0., in_) + (1. - arr) * 22., d = glyphs(P) - thin;
        [branch] if (d > -50.) {
            float2 n = 0.;
            [branch] if (d > -2.) n = float2(glyphs(P + float2(1.5, 0.)) - glyphs(P - float2(1.5, 0.)), glyphs(P + float2(0., 1.5)) - glyphs(P - float2(0., 1.5))) / 3.;
            float cov = saturate(d + .5), vy = saturate((P.y - 85.) / 250.);
            float2 bend = -n * .10 * exp(-max(d, 0.) * .09);
            float3 kk = t1.SampleLevel(lin, v + float2(bend.x / 4., bend.y + .2), 0).rgb;
            float3 hue = kk / max(max(kk.r, kk.g), max(kk.b, .25)), fill;
            float3 pearl = lerp(float3(.95, .97, .965), hue, .16 + .10 * act), thru = o * 1.9 + hue * (.13 + .22 * B);
            fill = lerp(pearl, thru + pearl * .10, smoothstep(.05, 1.05, vy) * .86);
            float edge = dot(n, normalize(float2(.5, 1.)));
            fill += exp(-sq((d - 1.3) * .75)) * (.16 + .50 * max(edge, 0.) + .20 * max(-edge, 0.)) * lerp(1., hue, .35);
            fill += exp(-sq((P.x + P.y * .6 + 250. - she * 1650.) / 62.)) * .55 * max(0., 1. - she);
            fill = lerp(lerp(float3(.20, .23, .22), hue * .30, .5) * (.75 + .35 * (1. - vy)), fill, in_) * smoothstep(0., .35, arr);
            float fl = exp(-25. * siz * .055), halo = max(0., exp(min(d, 0.) * .055) - fl) / (1. - fl) * (1. - cov);
            o += hue * halo * (.07 + .20 * B) * act * lerp(.15, 1., in_) * arr;
            o = lerp(o, fill, cov);
        }
    }
    [branch] if (acc.a > 0. && P.x > 950. && P.y > 335. + bar.z && P.y < 460. + bar.z) {
        float2 q = (P - float2(1270., 396. + bar.z)) / bar.xy, w = abs(q) - float2(310., 46.) + 34.;
        float d = length(max(w, 0.)) + min(max(w.x, w.y), 0.) - 34.;
        o = lerp(o, acc.rgb, saturate(.5 - d) * saturate(620. * vol - 310. - q.x + .5) * acc.a * in_);
    }
    o += (frac(sin(dot(P, float2(12.9898, 78.233))) * 43758.5453) - .5) / 200. * step(.002, o.g);
    return float4(o, 1.);
}
