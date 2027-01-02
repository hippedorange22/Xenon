//! Draws a Scene. Two swap chains under DirectComposition: the light, the lines and the
//! clock (see glow.hlsl), redrawn while something moves, and the words and controls above,
//! redrawn only when they change. Dropping `Gfx` frees the graphics device.
use crate::digits;
use crate::scene::*;
use windows::core::*;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Direct2D::Common::*;
use windows::Win32::Graphics::Direct2D::*;
use windows::Win32::Graphics::Direct3D::Fxc::D3DCompile;
use windows::Win32::Graphics::Direct3D::*;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::DirectComposition::*;
use windows::Win32::Graphics::DirectWrite::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::System::Com::*;
use windows_numerics::{Matrix3x2, Vector2};

pub const W: u32 = 1920;
pub const H: u32 = 480;
pub const ART: usize = 264; // the cover, at twice its size on screen
/// Inter, built in and never installed. If Windows cannot load it, its own font is used.
static INTER: &[u8] = include_bytes!("../fonts/InterVariable.ttf");
struct Face { family: HSTRING, from: Option<IDWriteFontCollection1> }
impl Face {
    fn load(dw: &IDWriteFactory) -> Self {
        unsafe { Face::inter(dw) }.unwrap_or_else(|_| Face { family: h!("Segoe UI Variable Display").clone(), from: None })
    }
    unsafe fn inter(dw: &IDWriteFactory) -> Result<Self> {
        let f: IDWriteFactory5 = dw.cast()?;
        let memory = f.CreateInMemoryFontFileLoader()?;
        f.RegisterFontFileLoader(&memory)?;
        let made = (|| {
            let file = memory.CreateInMemoryFontFileReference(&f, INTER.as_ptr() as _, INTER.len() as u32, None)?;
            let set = f.CreateFontSetBuilder()?;
            set.AddFontFile(&file)?;
            let from = f.CreateFontCollectionFromFontSet(&set.CreateFontSet()?)?;
            // Windows names the family itself ("Inter Variable Text"), so take what it gives.
            let mut name = [0u16; 64];
            from.GetFontFamily(0)?.GetFamilyNames()?.GetString(0, &mut name)?;
            let end = name.iter().position(|c| *c == 0).unwrap_or(0);
            let family = HSTRING::from_wide(&name[..end]);
            if !family.to_string_lossy().starts_with("Inter") { return Err(E_FAIL.into()); }
            Ok(Face { family, from: Some(from) })
        })();
        // Kept registered while in use: the glyphs are read from it as they are needed.
        if made.is_err() { let _ = f.UnregisterFontFileLoader(&memory); }
        made
    }
}
const LAMP: Vector2 = Vector2 { X: 1804.0, Y: 338.0 };
type Rgb = (u32, f32);
type Words = std::cell::RefCell<std::collections::HashMap<(String, u32, i32, u32), (IDWriteTextLayout, DWRITE_TEXT_METRICS)>>;

/// Cover pixels, normal and as shown when paused (greyer and darker).
pub struct Cover { full: Vec<u8>, dull: Vec<u8> }
impl Cover {
    fn from_bgra(full: Vec<u8>) -> Self {
        let mut dull = full.clone();
        for p in dull.chunks_exact_mut(4) {
            let g = p[2] as f32 * 0.213 + p[1] as f32 * 0.715 + p[0] as f32 * 0.072;
            for c in &mut p[..3] { *c = ((g + (*c as f32 - g) * 0.35) * 0.75) as u8; }
        }
        Cover { full, dull }
    }
    /// Without a picture: a soft blend of the three colours.
    pub fn from_colors(c: &[[f32; 3]; 3]) -> Self {
        let mut px = Vec::with_capacity(ART * ART * 4);
        for y in 0..ART { for x in 0..ART {
            let (u, v) = (x as f32 / ART as f32, y as f32 / ART as f32);
            let m = (((u * 0.64 + v * 0.77) / 1.41 - 0.3) / 0.5).clamp(0.0, 1.0);
            let g = 1.0 - (((u - 0.3).powi(2) + (v - 0.75).powi(2)).sqrt() / 0.43).min(1.0);
            for i in [2, 1, 0] { let base = c[0][i] + (c[1][i] - c[0][i]) * m; px.push(((base + (c[2][i] - base) * g) * 255.0) as u8); }
            px.push(255);
        } }
        Cover::from_bgra(px)
    }
    /// The three colours the glow is made of: the strongest hues of the picture, lifted
    /// to a similar brightness. A grey picture gives soft greys.
    pub fn colors(&self) -> [[f32; 3]; 3] {
        let mut bins = [([0f32; 3], 0f32); 12];
        let (mut grey, mut n) = (0.0, 0.0);
        for p in self.full.chunks_exact(4).step_by(37) {
            let c = [p[2] as f32 / 255.0, p[1] as f32 / 255.0, p[0] as f32 / 255.0];
            let (hi, lo) = (c[0].max(c[1]).max(c[2]), c[0].min(c[1]).min(c[2]));
            let d = hi - lo;
            grey += hi; n += 1.0;
            if d < 0.08 || hi < 0.12 { continue; }
            let h = if hi == c[0] { ((c[1] - c[2]) / d).rem_euclid(6.0) } else if hi == c[1] { (c[2] - c[0]) / d + 2.0 } else { (c[0] - c[1]) / d + 4.0 };
            let w = d * hi;
            let b = &mut bins[(h * 2.0) as usize % 12];
            for i in 0..3 { b.0[i] += c[i] * w; }
            b.1 += w;
        }
        bins.sort_by(|a, b| b.1.total_cmp(&a.1));
        let lift = |c: [f32; 3]| { let m = c[0].max(c[1]).max(c[2]).max(0.01); let k = m.clamp(0.55, 0.92) / m; c.map(|v| v * k) };
        if bins[0].1 < n * 0.004 { let g = (grey / n).clamp(0.35, 0.7); return [[g, g, g * 1.05], [g * 0.7, g * 0.75, g * 0.85], [g, g * 0.97, g * 0.9]]; }
        let first = lift(bins[0].0.map(|v| v / bins[0].1));
        let pick = |i: usize, shade: f32| if bins[i].1 > bins[0].1 * 0.08 { lift(bins[i].0.map(|v| v / bins[i].1)) } else { first.map(|v| v * shade) };
        [first, pick(1, 0.6), pick(2, 0.85)]
    }
    /// From an image file's bytes: centre-cropped and scaled.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        unsafe {
            let f: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
            let s = f.CreateStream()?;
            s.InitializeFromMemory(bytes)?;
            let frame = f.CreateDecoderFromStream(&s, std::ptr::null(), WICDecodeMetadataCacheOnDemand)?.GetFrame(0)?;
            let (mut w, mut h) = (0, 0);
            frame.GetSize(&mut w, &mut h)?;
            if w == 0 || h == 0 || w > 8192 || h > 8192 { return Err(E_INVALIDARG.into()); }
            let side = w.min(h);
            let clip = f.CreateBitmapClipper()?;
            clip.Initialize(&frame, &WICRect { X: ((w - side) / 2) as i32, Y: ((h - side) / 2) as i32, Width: side as i32, Height: side as i32 })?;
            let scale = f.CreateBitmapScaler()?;
            scale.Initialize(&clip, ART as u32, ART as u32, WICBitmapInterpolationModeFant)?;
            let conv = f.CreateFormatConverter()?;
            conv.Initialize(&scale, &GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, None, 0.0, WICBitmapPaletteTypeCustom)?;
            let mut px = vec![0u8; ART * ART * 4];
            conv.CopyPixels(std::ptr::null(), (ART * 4) as u32, &mut px)?;
            Ok(Cover::from_bgra(px))
        }
    }
}

struct Shown { comp: IDCompositionDesktopDevice, root: IDCompositionVisual3, _target: IDCompositionTarget, glow: IDXGISwapChain1, front: IDXGISwapChain1 }
/// A texture that is drawn to and then read.
struct Layer { to: ID3D11RenderTargetView, from: ID3D11ShaderResourceView }
pub struct Gfx {
    d3d: ID3D11Device, ctx: ID3D11DeviceContext, d2: ID2D1DeviceContext, factory: ID2D1Factory1, dw: IDWriteFactory, face: Face,
    vs: ID3D11VertexShader, ps: [ID3D11PixelShader; 2], cb: ID3D11Buffer, linear: ID3D11SamplerState, soft: Layer, hue: Layer, digits: Option<ID3D11ShaderResourceView>,
    out: ID3D11RenderTargetView, out_tex: ID3D11Texture2D, front: ID2D1Bitmap1,
    brush: ID2D1SolidColorBrush, mask: ID2D1GradientStopCollection, round: ID2D1StrokeStyle, prev: ID2D1PathGeometry, next: ID2D1PathGeometry, bulb: ID2D1PathGeometry, screen: ID2D1PathGeometry,
    covers: [Option<[ID2D1Bitmap1; 2]>; 2], shown: Option<Shown>,
    words: Words, // laying text out is the costly part of a frame, so it is kept
}

fn px(format: DXGI_FORMAT, alpha: D2D1_ALPHA_MODE) -> D2D1_PIXEL_FORMAT { D2D1_PIXEL_FORMAT { format, alphaMode: alpha } }
fn bitmap_props(options: D2D1_BITMAP_OPTIONS, alpha: D2D1_ALPHA_MODE) -> D2D1_BITMAP_PROPERTIES1 {
    D2D1_BITMAP_PROPERTIES1 { pixelFormat: px(DXGI_FORMAT_B8G8R8A8_UNORM, alpha), dpiX: 96.0, dpiY: 96.0, bitmapOptions: options, ..Default::default() }
}
fn color(c: u32, a: f32) -> D2D1_COLOR_F { D2D1_COLOR_F { r: (c >> 16 & 255) as f32 / 255.0, g: (c >> 8 & 255) as f32 / 255.0, b: (c & 255) as f32 / 255.0, a } }
fn mix(a: u32, b: u32, k: f32) -> u32 {
    let k = k.clamp(0.0, 1.0);
    [16, 8, 0].iter().fold(0, |o, s| { let (x, y) = ((a >> s & 255) as f32, (b >> s & 255) as f32); o | ((x + (y - x) * k) as u32) << s })
}
fn rect(r: Rect) -> D2D_RECT_F { D2D_RECT_F { left: r.x, top: r.y, right: r.x + r.w, bottom: r.y + r.h } }
fn rounded(r: Rect, radius: f32) -> D2D1_ROUNDED_RECT { D2D1_ROUNDED_RECT { rect: rect(r), radiusX: radius, radiusY: radius } }
fn v2(x: f32, y: f32) -> Vector2 { Vector2 { X: x, Y: y } }
/// Scale around a point, then move.
fn place(sx: f32, sy: f32, cx: f32, cy: f32, dx: f32, dy: f32) -> Matrix3x2 { Matrix3x2 { M11: sx, M12: 0.0, M21: 0.0, M22: sy, M31: cx - sx * cx + dx, M32: cy - sy * cy + dy } }
/// Draws in a 24-unit icon box of `size` centred on a point.
fn icon(size: f32, cx: f32, cy: f32, s: f32) -> Matrix3x2 { let k = size / 24.0 * s; Matrix3x2 { M11: k, M12: 0.0, M21: 0.0, M22: k, M31: cx - 12.0 * k, M32: cy - 12.0 * k } }

unsafe fn compile(entry: PCSTR, target: PCSTR) -> Result<Vec<u8>> {
    let src = include_str!("glow.hlsl");
    let (mut code, mut err) = (None, None);
    D3DCompile(src.as_ptr() as _, src.len(), None, None, None, entry, target, 0, 0, &mut code, Some(&mut err))?;
    let b: ID3DBlob = code.ok_or(E_FAIL)?;
    Ok(std::slice::from_raw_parts(b.GetBufferPointer() as *const u8, b.GetBufferSize()).to_vec())
}
unsafe fn path(f: &ID2D1Factory1, draw: impl FnOnce(&ID2D1GeometrySink)) -> Result<ID2D1PathGeometry> {
    let p: ID2D1PathGeometry = f.CreatePathGeometry()?.cast()?;
    let s = p.Open()?;
    draw(&s);
    s.Close()?;
    Ok(p)
}
unsafe fn figure(s: &ID2D1GeometrySink, pts: &[(f32, f32)], closed: bool) {
    s.BeginFigure(v2(pts[0].0, pts[0].1), if closed { D2D1_FIGURE_BEGIN_FILLED } else { D2D1_FIGURE_BEGIN_HOLLOW });
    for p in &pts[1..] { s.AddLine(v2(p.0, p.1)); }
    s.EndFigure(if closed { D2D1_FIGURE_END_CLOSED } else { D2D1_FIGURE_END_OPEN });
}

unsafe fn layer(d: &ID3D11Device, w: u32, h: u32, format: DXGI_FORMAT) -> Result<(ID3D11Texture2D, Layer)> {
    let desc = D3D11_TEXTURE2D_DESC { Width: w, Height: h, MipLevels: 1, ArraySize: 1, Format: format, SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        Usage: D3D11_USAGE_DEFAULT, BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32, ..Default::default() };
    let (mut tex, mut to, mut from) = (None, None, None);
    d.CreateTexture2D(&desc, None, Some(&mut tex))?;
    let tex: ID3D11Texture2D = tex.ok_or(E_FAIL)?;
    d.CreateRenderTargetView(&tex, None, Some(&mut to))?;
    d.CreateShaderResourceView(&tex, None, Some(&mut from))?;
    Ok((tex, Layer { to: to.ok_or(E_FAIL)?, from: from.ok_or(E_FAIL)? }))
}
/// Exactly the constant buffer in glow.hlsl.
#[repr(C)]
struct Uniforms { head: [f32; 16], colors: [[f32; 4]; 3], ripple: [f32; 4], accent: [f32; 4], bar: [f32; 4], zones: [[f32; 4]; ZONES], slots: [[f32; 4]; 5] }

impl Gfx {
    pub fn new() -> Result<Self> {
        unsafe {
            let (mut d3d, mut ctx) = (None, None);
            D3D11CreateDevice(None, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut d3d), None, Some(&mut ctx))?;
            let (d3d, ctx): (ID3D11Device, ID3D11DeviceContext) = (d3d.ok_or(E_FAIL)?, ctx.ok_or(E_FAIL)?);
            let dxgi: IDXGIDevice1 = d3d.cast()?;
            dxgi.SetMaximumFrameLatency(1)?;
            let factory: ID2D1Factory1 = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
            let d2 = factory.CreateDevice(&dxgi)?.CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)?;
            d2.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
            let (mut vs, mut cb, mut linear) = (None, None, None);
            d3d.CreateVertexShader(&compile(s!("vs"), s!("vs_4_0"))?, None, Some(&mut vs))?;
            let pass = |name| -> Result<ID3D11PixelShader> { let mut p = None; d3d.CreatePixelShader(&compile(name, s!("ps_4_0"))?, None, Some(&mut p))?; p.ok_or(E_FAIL.into()) };
            let ps = [pass(s!("soft"))?, pass(s!("full"))?];
            d3d.CreateSamplerState(&D3D11_SAMPLER_DESC { Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR, AddressU: D3D11_TEXTURE_ADDRESS_CLAMP, AddressV: D3D11_TEXTURE_ADDRESS_CLAMP, AddressW: D3D11_TEXTURE_ADDRESS_CLAMP, MaxLOD: f32::MAX, ..Default::default() }, Some(&mut linear))?;
            d3d.CreateBuffer(&D3D11_BUFFER_DESC { ByteWidth: size_of::<Uniforms>() as u32, Usage: D3D11_USAGE_DEFAULT, BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32, ..Default::default() }, None, Some(&mut cb))?;
            let (_, soft) = layer(&d3d, W / 2, H / 2, DXGI_FORMAT_R16G16B16A16_FLOAT)?;
            let (_, hue) = layer(&d3d, W / 2, H / 2, DXGI_FORMAT_R16G16B16A16_FLOAT)?;
            let (out_tex, out) = layer(&d3d, W, H, DXGI_FORMAT_B8G8R8A8_UNORM)?;
            let front = d2.CreateBitmap(D2D_SIZE_U { width: W, height: H }, None, 0, &bitmap_props(D2D1_BITMAP_OPTIONS_TARGET, D2D1_ALPHA_MODE_PREMULTIPLIED))?;
            let stops = [D2D1_GRADIENT_STOP { position: 0.0, color: color(0xffffff, 1.0) }, D2D1_GRADIENT_STOP { position: 1.0, color: color(0xffffff, 0.0) }];
            let mask = (*d2).CreateGradientStopCollection(&stops, D2D1_GAMMA_2_2, D2D1_EXTEND_MODE_CLAMP)?;
            let round = (*factory).CreateStrokeStyle(&D2D1_STROKE_STYLE_PROPERTIES { startCap: D2D1_CAP_STYLE_ROUND, endCap: D2D1_CAP_STYLE_ROUND, lineJoin: D2D1_LINE_JOIN_ROUND, miterLimit: 1.0, ..Default::default() }, None)?;
            let brush = d2.CreateSolidColorBrush(&color(0, 1.0), None)?;
            let prev = path(&factory, |s| { figure(s, &[(6.0, 5.0), (8.4, 5.0), (8.4, 19.0), (6.0, 19.0)], true); figure(s, &[(20.0, 5.0), (20.0, 19.0), (9.5, 12.0)], true); })?;
            let next = path(&factory, |s| { figure(s, &[(15.6, 5.0), (18.0, 5.0), (18.0, 19.0), (15.6, 19.0)], true); figure(s, &[(4.0, 5.0), (4.0, 19.0), (14.5, 12.0)], true); })?;
            let screen = path(&factory, |s| figure(s, &[(9.0, 20.0), (15.0, 20.0)], false))?;
            let bulb = path(&factory, |s| {
                figure(s, &[(9.5, 18.0), (14.5, 18.0)], false);
                figure(s, &[(10.5, 21.0), (13.5, 21.0)], false);
                s.BeginFigure(v2(8.8, 15.0), D2D1_FIGURE_BEGIN_HOLLOW);
                s.AddBezier(&D2D1_BEZIER_SEGMENT { point1: v2(7.3, 14.0), point2: v2(6.3, 12.4), point3: v2(6.3, 10.5) });
                s.AddArc(&D2D1_ARC_SEGMENT { point: v2(17.7, 10.5), size: D2D_SIZE_F { width: 5.7, height: 5.7 }, rotationAngle: 0.0, sweepDirection: D2D1_SWEEP_DIRECTION_CLOCKWISE, arcSize: D2D1_ARC_SIZE_SMALL });
                s.AddBezier(&D2D1_BEZIER_SEGMENT { point1: v2(17.7, 12.4), point2: v2(16.7, 14.0), point3: v2(15.2, 15.0) });
                s.EndFigure(D2D1_FIGURE_END_CLOSED);
            })?;
            // Not shared, so everything about the font goes away with this.
            let dw: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_ISOLATED)?;
            Ok(Gfx { face: Face::load(&dw), dw, vs: vs.ok_or(E_FAIL)?, ps, cb: cb.ok_or(E_FAIL)?, linear: linear.ok_or(E_FAIL)?, soft, hue, digits: None, out: out.to, out_tex, front, brush, mask, round, prev, next, bulb, screen,
                d3d, ctx, d2, factory, covers: [None, None], shown: None, words: Default::default() })
        }
    }
    /// Shows the picture in a window. Without this it only draws to memory.
    pub fn attach(&mut self, hwnd: HWND) -> Result<()> {
        unsafe {
            let dxgi: IDXGIDevice = self.d3d.cast()?;
            let f: IDXGIFactory2 = dxgi.GetAdapter()?.GetParent()?;
            let desc = |w, h, alpha| DXGI_SWAP_CHAIN_DESC1 { Width: w, Height: h, Format: DXGI_FORMAT_B8G8R8A8_UNORM, SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 }, BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                BufferCount: 2, Scaling: DXGI_SCALING_STRETCH, SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, AlphaMode: alpha, ..Default::default() };
            let glow = f.CreateSwapChainForComposition(&self.d3d, &desc(W, H, DXGI_ALPHA_MODE_IGNORE), None)?;
            let front = f.CreateSwapChainForComposition(&self.d3d, &desc(W, H, DXGI_ALPHA_MODE_PREMULTIPLIED), None)?;
            let comp: IDCompositionDesktopDevice = DCompositionCreateDevice2(&dxgi)?;
            let target = comp.CreateTargetForHwnd(hwnd, true)?;
            let (root, a, b) = (comp.CreateVisual()?, comp.CreateVisual()?, comp.CreateVisual()?);
            a.SetContent(&glow)?;
            b.SetContent(&front)?;
            root.AddVisual(&a, false, None)?;
            root.AddVisual(&b, true, &a)?;
            target.SetRoot(&root)?;
            comp.Commit()?;
            // Drawn to directly. Buffer 0 is always the one that is free.
            let mut out = None;
            self.d3d.CreateRenderTargetView(&glow.GetBuffer::<ID3D11Texture2D>(0)?, None, Some(&mut out))?;
            self.out = out.ok_or(E_FAIL)?;
            self.shown = Some(Shown { comp, root: root.cast()?, _target: target, glow, front });
        }
        Ok(())
    }
    /// Fades the whole panel, 0 to 1.
    pub fn set_opacity(&self, v: f32) -> Result<()> {
        let Some(w) = &self.shown else { return Ok(()) };
        unsafe { w.root.SetOpacity2(v.clamp(0.0, 1.0))?; w.comp.Commit() }
    }
    /// Drops both covers and all laid-out words.
    pub fn forget(&mut self) {
        self.covers = [None, None];
        self.words.borrow_mut().clear();
    }
    /// Makes `c` the current cover and keeps the one before for the slide.
    pub fn set_cover(&mut self, c: &Cover) -> Result<()> {
        let make = |px: &Vec<u8>| unsafe { self.d2.CreateBitmap(D2D_SIZE_U { width: ART as u32, height: ART as u32 }, Some(px.as_ptr() as _), (ART * 4) as u32, &bitmap_props(D2D1_BITMAP_OPTIONS_NONE, D2D1_ALPHA_MODE_PREMULTIPLIED)) };
        let new = [make(&c.full)?, make(&c.dull)?];
        self.covers[1] = self.covers[0].replace(new);
        Ok(())
    }

    /// Draws one frame: the light and the clock always, the rest only when `front`.
    pub fn draw(&mut self, s: &Scene, now: f64, front: bool, vsync: bool) -> Result<()> {
        unsafe {
            if self.digits.is_none() { self.digits = Some(self.make_digits()?); }
            self.draw_light(s, now);
            if front { self.draw_front(s, now)?; }
            let Some(w) = &self.shown else { return Ok(()) };
            if front {
                let back: ID3D11Texture2D = w.front.GetBuffer(0)?;
                let tex: ID3D11Texture2D = self.front.GetSurface()?.cast()?;
                self.ctx.CopyResource(&back, &tex);
                w.front.Present(0, DXGI_PRESENT(0)).ok()?;
            }
            w.glow.Present(vsync as u32, DXGI_PRESENT(0)).ok()
        }
    }
    unsafe fn draw_light(&self, s: &Scene, now: f64) {
        let four = |c: [f32; 3]| [c[0], c[1], c[2], 0.0];
        let (place, size) = s.digits();
        let (rise, seen) = s.entrance(now, 6, 0.22);
        let (h, k) = (s.held.at(now), s.accent());
        let u = Uniforms {
            head: [s.t, s.l, s.level, s.music, s.rgb, s.bass, s.mid, s.high, 1.0 - (1.0 - s.grown).powi(3), s.sheen, size, s.volume, s.glow, 0.0, 0.0, 0.0],
            colors: s.colors.map(four), ripple: four(s.ripple), accent: [k[0], k[1], k[2], (0.62 + 0.33 * h.clamp(0.0, 1.0)) * seen], bar: [1.0 + 0.015 * h, 1.0 + 0.1 * h, rise * 92.0, 0.0],
            zones: s.zones.map(four), slots: place,
        };
        let x = &self.ctx;
        x.UpdateSubresource(&self.cb, 0, None, &u as *const _ as _, 0, 0);
        x.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        x.VSSetShader(&self.vs, None);
        x.PSSetConstantBuffers(0, Some(&[Some(self.cb.clone())]));
        x.PSSetSamplers(0, Some(&[Some(self.linear.clone())]));
        let pass = |i: usize, w: u32, h: u32, to: &[Option<ID3D11RenderTargetView>], from: &[Option<ID3D11ShaderResourceView>]| {
            x.OMSetRenderTargets(Some(to), None);
            x.PSSetShaderResources(0, Some(from));
            x.RSSetViewports(Some(&[D3D11_VIEWPORT { Width: w as f32, Height: h as f32, MaxDepth: 1.0, ..Default::default() }]));
            x.PSSetShader(&self.ps[i], None);
            x.Draw(3, 0);
            x.PSSetShaderResources(0, Some(&[None, None, None]));
        };
        let from = |l: &Layer| Some(l.from.clone());
        pass(0, W / 2, H / 2, &[Some(self.soft.to.clone()), Some(self.hue.to.clone())], &[]);
        pass(1, W, H, &[Some(self.out.clone())], &[from(&self.soft), from(&self.hue), self.digits.clone()]);
        x.OMSetRenderTargets(None, None);
    }
    /// The digits as distances.
    unsafe fn make_digits(&self) -> Result<ID3D11ShaderResourceView> {
        let n = digits::CHARS.len();
        let (w, h) = ((n * digits::CW) as u32, digits::CH as u32);
        let size = D2D_SIZE_U { width: w, height: h };
        let d = &self.d2;
        let all = d.CreateBitmap(size, None, 0, &bitmap_props(D2D1_BITMAP_OPTIONS_TARGET, D2D1_ALPHA_MODE_PREMULTIPLIED))?;
        d.SetTarget(&all);
        d.BeginDraw();
        d.SetTransform(&place(1.0, 1.0, 0.0, 0.0, 0.0, 0.0));
        d.Clear(None);
        for (i, c) in digits::CHARS.chars().enumerate() {
            let (l, m) = self.layout(&c.to_string(), 512.0, 700, 1000.0)?;
            let mut line = [DWRITE_LINE_METRICS::default()];
            l.GetLineMetrics(Some(&mut line), &mut 0)?;
            let base = if c == ':' { 398.0 } else { 426.0 }; // the colon sits a little higher
            d.DrawTextLayout(v2((i * digits::CW + digits::CW / 2) as f32 - m.width / 2.0, base - line[0].baseline), &l, self.ink((0xffffff, 1.0)), D2D1_DRAW_TEXT_OPTIONS_NONE);
        }
        let drawn = d.EndDraw(None, None);
        d.SetTarget(None);
        drawn?;
        let cpu = d.CreateBitmap(size, None, 0, &bitmap_props(D2D1_BITMAP_OPTIONS_CPU_READ | D2D1_BITMAP_OPTIONS_CANNOT_DRAW, D2D1_ALPHA_MODE_PREMULTIPLIED))?;
        cpu.CopyFromBitmap(None, &all, None)?;
        let m = cpu.Map(D2D1_MAP_OPTIONS_READ)?;
        let cover: Vec<u8> = std::slice::from_raw_parts(m.bits, (m.pitch * h) as usize).chunks_exact(m.pitch as usize).flat_map(|r| r[..w as usize * 4].chunks_exact(4).map(|p| p[3])).collect();
        cpu.Unmap()?;
        let px = digits::atlas(&cover);
        let desc = D3D11_TEXTURE2D_DESC { Width: w, Height: h, MipLevels: 1, ArraySize: 1, Format: DXGI_FORMAT_R16_UNORM, SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_IMMUTABLE, BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32, ..Default::default() };
        let (mut tex, mut view) = (None, None);
        self.d3d.CreateTexture2D(&desc, Some(&D3D11_SUBRESOURCE_DATA { pSysMem: px.as_ptr() as _, SysMemPitch: w * 2, SysMemSlicePitch: 0 }), Some(&mut tex))?;
        let tex: ID3D11Texture2D = tex.ok_or(E_FAIL)?;
        self.d3d.CreateShaderResourceView(&tex, None, Some(&mut view))?;
        view.ok_or(E_FAIL.into())
    }
    unsafe fn draw_front(&self, s: &Scene, now: f64) -> Result<()> {
        let d = &self.d2;
        d.SetTarget(&self.front);
        d.BeginDraw();
        d.SetTransform(&place(1.0, 1.0, 0.0, 0.0, 0.0, 0.0));
        d.Clear(None);
        let (rise, seen) = s.entrance(now, 3, 0.22);
        if s.dark() || s.sweeping() && seen >= 1.0 { self.text(&s.date, 40.0, 600, 60.0, 372.0, 860.0, 48.0, 0.0, (0x333d39, 1.0))?; }
        if !s.dark() {
            if s.sweeping() {
                // The light's edge: everything lit is cut off around the lamp.
                let r = s.l * 2760.0;
                let g = (*self.d2).CreateRadialGradientBrush(&D2D1_RADIAL_GRADIENT_BRUSH_PROPERTIES { center: LAMP, gradientOriginOffset: v2(0.0, 0.0), radiusX: r.max(1.0), radiusY: r.max(1.0) }, None, &self.edge(r)?)?;
                d.PushLayer(&D2D1_LAYER_PARAMETERS1 { contentBounds: D2D_RECT_F { left: 0.0, top: 0.0, right: W as f32, bottom: H as f32 }, maskAntialiasMode: D2D1_ANTIALIAS_MODE_ALIASED, maskTransform: place(1.0, 1.0, 0.0, 0.0, 0.0, 0.0),
                    opacity: 1.0, opacityBrush: std::mem::ManuallyDrop::new(Some(g.cast()?)), ..Default::default() }, None);
            }
            d.SetTransform(&place(1.0, 1.0, 0.0, 0.0, 0.0, rise * 48.0));
            self.text(&s.date, 40.0, 600, 60.0, 372.0, 860.0, 48.0, 0.0, (0xc3ceca, seen))?;
            self.music(s, now)?;
            if s.sweeping() { d.PopLayer(); }
        }
        let peek = s.peek.at(now);
        if peek > 0.0 { for i in 0..3 { self.button(s, now, i, DIM_ROW[i], (0xffffff, 0.039 * peek), (0x5f7469, peek), s.lift.at(now))?; } }
        self.switch(s, now, 0)?;
        self.switch(s, now, 1)?;
        d.SetTransform(&place(1.0, 1.0, 0.0, 0.0, 0.0, 0.0));
        let r = d.EndDraw(None, None);
        d.SetTarget(None);
        r
    }
    unsafe fn edge(&self, r: f32) -> Result<ID2D1GradientStopCollection> {
        if r <= 260.0 { return Ok(self.mask.clone()); }
        let stops = [D2D1_GRADIENT_STOP { position: 1.0 - 260.0 / r, color: color(0xffffff, 1.0) }, D2D1_GRADIENT_STOP { position: 1.0, color: color(0xffffff, 0.0) }];
        (*self.d2).CreateGradientStopCollection(&stops, D2D1_GAMMA_2_2, D2D1_EXTEND_MODE_CLAMP)
    }
    fn ink(&self, c: Rgb) -> &ID2D1SolidColorBrush { unsafe { self.brush.SetColor(&color(c.0, c.1)); } &self.brush }

    // ── Text ──
    unsafe fn layout(&self, text: &str, size: f32, weight: i32, width: f32) -> Result<(IDWriteTextLayout, DWRITE_TEXT_METRICS)> {
        let key = (text.to_string(), size as u32, weight, width as u32);
        if let Some(hit) = self.words.borrow().get(&key) { return Ok(hit.clone()); }
        let f = self.dw.CreateTextFormat(&self.face.family, self.face.from.as_ref().map(|c| c.cast::<IDWriteFontCollection>()).transpose()?.as_ref(), DWRITE_FONT_WEIGHT(weight), DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, size, w!("en-GB"))?;
        f.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
        let t: Vec<u16> = text.encode_utf16().collect();
        let l = self.dw.CreateTextLayout(&t, &f, width, 1000.0)?;
        let all = DWRITE_TEXT_RANGE { startPosition: 0, length: t.len() as u32 };
        // Only the song title is set a little tighter.
        if size == 46.0 { l.cast::<IDWriteTextLayout1>()?.SetCharacterSpacing(0.0, size * -0.015, 0.0, all)?; }
        l.SetTrimming(&DWRITE_TRIMMING { granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER, ..Default::default() }, &self.dw.CreateEllipsisTrimmingSign(&f)?)?;
        let mut m = DWRITE_TEXT_METRICS::default();
        l.GetMetrics(&mut m)?;
        let mut words = self.words.borrow_mut();
        if words.len() > 60 { words.clear(); }
        words.insert(key, (l.clone(), m));
        Ok((l, m))
    }
    /// One line in a CSS line box: `y` is its top, `line` its height. `side` is 0 left, 0.5 centred, 1 right.
    unsafe fn text(&self, text: &str, size: f32, weight: i32, x: f32, y: f32, width: f32, line: f32, side: f32, c: Rgb) -> Result<()> {
        if text.is_empty() || c.1 <= 0.0 { return Ok(()); }
        let (l, m) = self.layout(text, size, weight, width)?;
        self.d2.DrawTextLayout(v2(x + (width - m.width.min(width)) * side, y + (line - m.height) / 2.0), &l, self.ink(c), D2D1_DRAW_TEXT_OPTIONS_NONE);
        Ok(())
    }
    // ── Music ──
    unsafe fn cover(&self, which: usize, r: Rect, dull: f32, op: f32) {
        let Some(pair) = &self.covers[which] else { return };
        for (b, o) in [(&pair[0], 1.0), (&pair[1], dull.clamp(0.0, 1.0))] {
            if o > 0.0 { self.d2.DrawBitmap(b, Some(&rect(r)), o * op, D2D1_INTERPOLATION_MODE_LINEAR, None, None); }
        }
    }
    unsafe fn music(&self, s: &Scene, now: f64) -> Result<()> {
        let d = &self.d2;
        let art = Rect { x: 960.0, y: 38.0, w: 132.0, h: 132.0 };
        let (rise, seen) = s.entrance(now, 4, 0.22);
        let (pa, dy) = (s.art.at(now), rise * 132.0);
        d.SetTransform(&place(1.0 - 0.12 * pa, 1.0 - 0.12 * pa, 1026.0, 104.0, 0.0, dy));
        let shape = self.factory.CreateRoundedRectangleGeometry(&rounded(art, 20.0))?;
        d.PushLayer(&D2D1_LAYER_PARAMETERS1 { contentBounds: rect(art), geometricMask: std::mem::ManuallyDrop::new(Some(shape.cast()?)), maskAntialiasMode: D2D1_ANTIALIAS_MODE_PER_PRIMITIVE, maskTransform: place(1.0, 1.0, 0.0, 0.0, 0.0, 0.0), opacity: seen, ..Default::default() }, None);
        let slide = s.swap.as_ref().map(|w| (w.dir, Ease::Bez(0.2, 0.9, 0.25, 1.0).at((now - w.start) as f32 / 520.0)));
        if let Some((dir, e)) = slide {
            self.cover(1, Rect { x: art.x - dir * 52.8 * e, ..art }, pa, 1.0 - 0.7 * e);
            self.cover(0, Rect { x: art.x + dir * 132.0 * (1.0 - e), ..art }, pa, 1.0);
        } else { self.cover(0, art, pa, 1.0); }
        d.PopLayer();
        // The old words leave first, then the new ones come in, the artist just behind.
        let t = s.swap.as_ref().map_or(1e9, |w| now - w.start) as f32;
        let words = match &s.swap { Some(w) if t < 140.0 => &w.old, _ => &s.track };
        let dir = s.swap.as_ref().map_or(0.0, |w| w.dir);
        let y = if words.artist.is_empty() { 76.4 } else { 55.6 };
        for (i, (text, size, weight, top, line, c)) in [(&words.title, 46.0, 800, y, 55.2, 0xeef3f1), (&words.artist, 32.0, 500, y + 55.2, 41.6, 0xb7c4be)].into_iter().enumerate() {
            let (dx, op) = if t < 140.0 { let e = EASE_IN.at(t / 140.0); (-dir * 24.0 * e, 1.0 - e) }
                else { let e = Ease::Bez(0.2, 0.9, 0.25, 1.0).at((t - 140.0 - i as f32 * 60.0) / 460.0); (dir * 34.0 * (1.0 - e), e.min(1.0)) };
            d.SetTransform(&place(1.0, 1.0, 0.0, 0.0, dx, dy));
            self.text(text, size, weight, 1116.0, top, 464.0, line, 0.0, (c, op * seen))?;
        }
        let (rise, seen) = s.entrance(now, 5, 0.22);
        for i in 0..3 {
            let p = s.press[i].at(now).clamp(0.0, 1.0);
            let (bg, fg) = if i == 1 { ((mix(0xf2f6f4, 0xffffff, p), seen), (0x08110c, seen)) } else { ((0xffffff, (0.078 + 0.09 * p) * seen), (0xf2f6f4, seen)) };
            self.button(s, now, i, ROW[i], bg, fg, rise * 118.0)?;
        }
        let (rise, seen) = s.entrance(now, 6, 0.22);
        let h = s.held.at(now);
        d.SetTransform(&place(1.0 + 0.015 * h, 1.0 + 0.1 * h, 1270.0, 396.0, 0.0, rise * 92.0));
        d.FillRoundedRectangle(&rounded(VOLUME, 34.0), self.ink((0xffffff, 0.078 * seen)));
        // Its fill is below, with the light, because its colour moves with the music.
        for (off, c) in [(2.0, (0, 0.35 * seen)), (0.0, (0xffffff, seen))] {
            self.text("Volume", 34.0, 700, 990.0, 350.0 + off, 300.0, 92.0, 0.0, c)?;
            self.text(&format!("{}", (s.volume * 100.0).round()), 34.0, 700, 1250.0, 350.0 + off, 300.0, 92.0, 1.0, c)?;
        }
        Ok(())
    }
    unsafe fn button(&self, s: &Scene, now: f64, i: usize, r: Rect, bg: Rgb, fg: Rgb, dy: f32) -> Result<()> {
        let d = &self.d2;
        let scale = 1.0 - 0.08 * s.press[i].at(now);
        let (cx, cy) = (r.x + r.w / 2.0, r.y + r.h / 2.0);
        d.SetTransform(&place(scale, scale, cx, cy, 0.0, dy));
        d.FillRoundedRectangle(&rounded(r, 34.0), self.ink(bg));
        if i != 1 {
            d.SetTransform(&icon(50.0, cx + s.nudge[i].at(now), cy + dy, scale));
            d.FillGeometry(if i == 0 { &self.prev } else { &self.next }, self.ink(fg), None);
            return Ok(());
        }
        // Two bars that fold into a triangle.
        let k = s.paused.at(now);
        let shape = |a: [(f32, f32); 4], b: [(f32, f32); 4]| std::array::from_fn::<(f32, f32), 4, _>(|n| (cx - 26.0 + 52.0 * (a[n].0 + (b[n].0 - a[n].0) * k), cy - 28.0 + 56.0 * (a[n].1 + (b[n].1 - a[n].1) * k)));
        let (l, rt) = (shape([(0.08, 0.0), (0.38, 0.0), (0.38, 1.0), (0.08, 1.0)], [(0.10, 0.0), (0.555, 0.25), (0.555, 0.75), (0.10, 1.0)]),
            shape([(0.62, 0.0), (0.92, 0.0), (0.92, 1.0), (0.62, 1.0)], [(0.55, 0.25), (1.0, 0.5), (1.0, 0.5), (0.55, 0.75)]));
        let g = path(&self.factory, |s| { s.SetFillMode(D2D1_FILL_MODE_WINDING); figure(s, &l, true); figure(s, &rt, true); })?;
        d.FillGeometry(&g, self.ink(fg), None);
        Ok(())
    }

    // ── Switches ──
    unsafe fn switch(&self, s: &Scene, now: f64, i: usize) -> Result<()> {
        let d = &self.d2;
        let (r, night, off, hi, lo) = (if i == 0 { SCREENS } else { LIGHTS }, s.night.at(now), s.tint[i].at(now), s.label[i].at(now), 1.0 - s.label[i].at(now));
        let (rise, seen) = if i == 0 { s.entrance(now, 7, 0.22) } else { (0.0, 1.0) };
        let op = seen * if i == 0 { 1.0 - night } else { 1.0 };
        if op <= 0.0 { return Ok(()); }
        let dy = rise * r.h;
        d.SetTransform(&place(1.0, 1.0, 0.0, 0.0, 0.0, dy));
        d.FillRoundedRectangle(&rounded(r, 69.0), self.ink((0xffffff, 0.07 * (1.0 - night) * op)));
        let name = if i == 0 { "Screens" } else { "Lights" };
        self.text(name, 27.0, 600, r.x, r.y + 404.0 - 70.0 - 29.7, r.w, 29.7, 0.5, (0xdbe5e0, lo * op))?;
        if i == 0 { self.text(name, 27.0, 600, r.x, r.y + 70.0, r.w, 29.7, 0.5, (0xdbe5e0, hi * op))?; } else {
            let c = (mix(0xdbe5e0, 0xa56a2c, night), hi * (1.0 - night + night * 0.8 * s.peek.at(now)));
            self.text("Tap for", 27.0, 600, r.x, r.y + 70.0, r.w, 29.7, 0.5, c)?;
            self.text("light", 27.0, 600, r.x, r.y + 99.7, r.w, 29.7, 0.5, c)?;
        }
        let k = Rect { x: r.x + 12.0, y: r.y + 12.0 + 200.0 * s.knob[i].at(now), w: 114.0, h: 180.0 };
        let (cx, cy, scale) = (k.x + 57.0, k.y + 90.0, 1.0 - 0.06 * s.press[i + 4].at(now));
        let (bg, fg) = if i == 0 { (mix(0xf2f6f4, 0x26302c, off), mix(0x08110c, 0x9fb0a8, off)) } else { (mix(0xffe2b8, 0x1d1309, off), mix(0x3a2207, 0xd98a35, off)) };
        d.SetTransform(&place(scale, scale, cx, cy, 0.0, dy));
        d.FillRoundedRectangle(&rounded(k, 57.0), self.ink((bg, op)));
        d.SetTransform(&icon(58.0, cx, cy + dy, scale));
        let ink = self.ink((fg, op));
        if i == 0 {
            d.DrawRoundedRectangle(&rounded(Rect { x: 3.0, y: 4.5, w: 18.0, h: 12.0 }, 1.5), ink, 2.0, &self.round);
            d.DrawGeometry(&self.screen, ink, 2.0, &self.round);
        } else {
            d.DrawGeometry(&self.bulb, ink, 2.0, &self.round);
            let n = 1.0 - off;
            if n > 0.02 { for (x, y, dx, ey) in [(12.0, 2.8, 0.0, -1.8), (19.0, 5.5, 1.3, -1.3), (5.0, 5.5, -1.3, -1.3)] { d.DrawLine(v2(x, y), v2(x + dx * n, y + ey * n), ink, 2.0, &self.round); } }
        }
        Ok(())
    }

    /// What is on screen, as a PNG. For checking the look without a display.
    pub fn save_png(&self, file: &str) -> Result<()> {
        unsafe {
            let d = &self.d2;
            let size = D2D_SIZE_U { width: W, height: H };
            let all = d.CreateBitmap(size, None, 0, &bitmap_props(D2D1_BITMAP_OPTIONS_TARGET, D2D1_ALPHA_MODE_IGNORE))?;
            let surface: IDXGISurface = self.out_tex.cast()?;
            let glow = d.CreateBitmapFromDxgiSurface(&surface, Some(&bitmap_props(D2D1_BITMAP_OPTIONS_NONE, D2D1_ALPHA_MODE_IGNORE)))?;
            d.SetTarget(&all);
            d.BeginDraw();
            d.SetTransform(&place(1.0, 1.0, 0.0, 0.0, 0.0, 0.0));
            d.DrawBitmap(&glow, Some(&D2D_RECT_F { left: 0.0, top: 0.0, right: W as f32, bottom: H as f32 }), 1.0, D2D1_INTERPOLATION_MODE_LINEAR, None, None);
            d.DrawBitmap(&self.front, None, 1.0, D2D1_INTERPOLATION_MODE_LINEAR, None, None);
            d.EndDraw(None, None)?;
            d.SetTarget(None);
            let cpu = d.CreateBitmap(size, None, 0, &bitmap_props(D2D1_BITMAP_OPTIONS_CPU_READ | D2D1_BITMAP_OPTIONS_CANNOT_DRAW, D2D1_ALPHA_MODE_IGNORE))?;
            cpu.CopyFromBitmap(None, &all, None)?;
            let m = cpu.Map(D2D1_MAP_OPTIONS_READ)?;
            let f: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
            let out = f.CreateStream()?;
            out.InitializeFromFilename(&HSTRING::from(file), GENERIC_WRITE.0)?;
            let enc = f.CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())?;
            enc.Initialize(&out, WICBitmapEncoderNoCache)?;
            let mut frame = None;
            enc.CreateNewFrame(&mut frame, std::ptr::null_mut())?;
            let frame: IWICBitmapFrameEncode = frame.ok_or(E_FAIL)?;
            frame.Initialize(None)?;
            frame.SetSize(W, H)?;
            frame.SetPixelFormat(&mut GUID_WICPixelFormat24bppBGR.clone())?;
            let rows = std::slice::from_raw_parts(m.bits, (m.pitch * H) as usize).chunks_exact(m.pitch as usize);
            let rgb: Vec<u8> = rows.flat_map(|r| r[..W as usize * 4].chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]])).collect();
            frame.WritePixels(H, W * 3, &rgb)?;
            frame.Commit()?;
            enc.Commit()?;
            cpu.Unmap()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inter_loads_from_memory() {
        unsafe {
            let dw: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_ISOLATED).unwrap();
            let face = Face::inter(&dw).unwrap();
            let from = face.from.unwrap();
            for i in 0..from.GetFontFamilyCount() { let f = from.GetFontFamily(i).unwrap(); let mut n = [0u16; 64]; f.GetFamilyNames().unwrap().GetString(0, &mut n).unwrap(); println!("{i} {} {}", String::from_utf16_lossy(&n).trim_end_matches('\0'), f.GetFontCount()); }
            println!("using {}", face.family);
            let family = from.GetFontFamily(0).unwrap();
            let heaviest = family.GetFirstMatchingFont(DWRITE_FONT_WEIGHT(800), DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL).unwrap();
            assert_eq!(heaviest.GetWeight(), DWRITE_FONT_WEIGHT(800));
        }
    }
}
