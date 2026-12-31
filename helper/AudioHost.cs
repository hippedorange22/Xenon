using System.Runtime.InteropServices;

namespace XenonHelper;

// Loudness per frequency band of whatever the PC is playing, for the dashboard's
// background visualizer. WASAPI loopback on the default output, 24 kHz mono.
//
// Output, one line per frame while there is sound (about 45 a second):
//   48 hex digits = 24 bands, low to high, 00 (silent) to FF
// and a single line of zeros when the sound stops. Only these levels leave the
// process: the samples stay in one small ring buffer that is constantly overwritten.
//
// COM is called through raw vtables because trimmed builds have no built-in COM interop.
internal static unsafe class AudioHost
{
    private const int Rate = 24000, Size = 1024, Bands = 24, FrameMs = 20;
    private static readonly Guid ClsidEnumerator = new("BCDE0395-E52F-467C-8E3D-C4579291692E");
    private static readonly Guid IidEnumerator = new("A95664D2-9614-4F35-A746-DE8DB63617E6");
    private static readonly Guid IidAudioClient = new("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2");
    private static readonly Guid IidCapture = new("C8ADBD64-E71E-48A0-A4DE-185C395CD317");

    [DllImport("ole32.dll")] private static extern int CoInitializeEx(void* reserved, uint mode);
    [DllImport("ole32.dll")] private static extern int CoCreateInstance(Guid* cls, void* outer, uint ctx, Guid* iid, void** obj);

    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint ms);

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct WaveFormat { public ushort Tag, Channels; public uint Rate, BytesPerSec; public ushort Align, Bits, Extra; }

    private static void* Slot(void* obj, int i) => (*(void***)obj)[i];
    private static void Release(ref void* obj)
    {
        if (obj == null) return;
        ((delegate* unmanaged[Stdcall]<void*, uint>)Slot(obj, 2))(obj);
        obj = null;
    }
    private static void Check(int hr) { if (hr < 0) Marshal.ThrowExceptionForHR(hr); }

    private static volatile bool _stop;

    public static int Run()
    {
        new Thread(() => { try { while (Console.In.ReadLine() != null) { } } catch { } _stop = true; })
        { IsBackground = true, Name = "stdin-watch" }.Start();

        _ = timeBeginPeriod(1);      // without it a 20 ms wait takes 31: the light would trail the beat
        _ = CoInitializeEx(null, 0);
        void* en = null;
        Guid cls = ClsidEnumerator, iid = IidEnumerator;
        Check(CoCreateInstance(&cls, null, 1, &iid, &en));
        while (!_stop)
        {
            // Ends when the default output changes or disappears; then open the new one.
            try { Capture(en); } catch (Exception e) { Console.Error.WriteLine(e.Message); }
            if (!_stop) Thread.Sleep(1000);
        }
        return 0;
    }

    private static void* DefaultDevice(void* en)
    {
        void* dev = null;
        Check(((delegate* unmanaged[Stdcall]<void*, int, int, void**, int>)Slot(en, 4))(en, 0, 1, &dev));
        return dev;
    }
    private static string IdOf(void* dev)
    {
        char* id = null;
        Check(((delegate* unmanaged[Stdcall]<void*, char**, int>)Slot(dev, 5))(dev, &id));
        var s = new string(id);
        Marshal.FreeCoTaskMem((nint)id);
        return s;
    }

    private static void Capture(void* en)
    {
        void* dev = null, client = null, cap = null;
        try
        {
            dev = DefaultDevice(en);
            var id = IdOf(dev);
            Guid iid = IidAudioClient;
            Check(((delegate* unmanaged[Stdcall]<void*, Guid*, uint, void*, void**, int>)Slot(dev, 3))(dev, &iid, 23, null, &client));
            var fmt = new WaveFormat { Tag = 3, Channels = 1, Rate = Rate, BytesPerSec = Rate * 4, Align = 4, Bits = 32 };
            // Shared mode; loopback, and let Windows convert to the format above.
            Check(((delegate* unmanaged[Stdcall]<void*, int, uint, long, long, WaveFormat*, Guid*, int>)Slot(client, 3))
                (client, 0, 0x00020000u | 0x80000000u | 0x08000000u, 2_000_000, 0, &fmt, null));
            iid = IidCapture;
            Check(((delegate* unmanaged[Stdcall]<void*, Guid*, void**, int>)Slot(client, 14))(client, &iid, &cap));
            Check(((delegate* unmanaged[Stdcall]<void*, int>)Slot(client, 10))(client));

            var next = (delegate* unmanaged[Stdcall]<void*, uint*, int>)Slot(cap, 5);
            var get = (delegate* unmanaged[Stdcall]<void*, byte**, uint*, uint*, ulong*, ulong*, int>)Slot(cap, 3);
            var done = (delegate* unmanaged[Stdcall]<void*, uint, int>)Slot(cap, 4);
            var ring = new float[Size];
            var spectrum = new Spectrum(Rate, Size, Bands);
            int pos = 0, ticks = 0;
            bool wasSilent = true;
            var line = new char[Bands * 2 + 1];
            line[^1] = '\n';

            while (!_stop)
            {
                Thread.Sleep(FrameMs);
                float peak = 0;
                uint n;
                Check(next(cap, &n));
                while (n > 0)
                {
                    byte* data; uint frames, flags;
                    Check(get(cap, &data, &frames, &flags, null, null));
                    var f = (float*)data;
                    for (uint i = 0; i < frames; i++)
                    {
                        var v = (flags & 2) != 0 ? 0f : f[i];
                        ring[pos] = v; pos = (pos + 1) % Size;
                        if (v < 0) v = -v;
                        if (v > peak) peak = v;
                    }
                    Check(done(cap, frames));
                    Check(next(cap, &n));
                }
                var silent = peak < 0.0004f;
                if (!(silent && wasSilent))
                {
                    var bands = spectrum.Compute(ring, pos, silent);
                    for (var i = 0; i < Bands; i++)
                    {
                        line[i * 2] = "0123456789abcdef"[bands[i] >> 4];
                        line[i * 2 + 1] = "0123456789abcdef"[bands[i] & 15];
                    }
                    Console.Out.Write(line);
                    Console.Out.Flush();
                }
                wasSilent = silent;
                if (++ticks % 90 == 0)
                {
                    void* now = DefaultDevice(en);
                    try { if (IdOf(now) != id) return; } finally { Release(ref now); }
                }
            }
        }
        finally { Release(ref cap); Release(ref client); Release(ref dev); }
    }

    // FFT, grouped into bands evenly spaced by ear (logarithmic), levelled against the
    // loudest recent moment so quiet and loud songs both fill the range.
    private sealed class Spectrum
    {
        private readonly int _n;
        private readonly float[] _re, _im, _window, _cos, _sin;
        private readonly int[] _edge, _rev;
        private readonly byte[] _out;
        private float _top = -30;

        public Spectrum(int rate, int n, int bands)
        {
            _n = n;
            _re = new float[n]; _im = new float[n]; _window = new float[n]; _rev = new int[n];
            _cos = new float[n / 2]; _sin = new float[n / 2];
            _out = new byte[bands];
            var bits = (int)Math.Log2(n);
            for (var i = 0; i < n; i++)
            {
                _window[i] = 0.5f - 0.5f * MathF.Cos(2 * MathF.PI * i / (n - 1));
                for (var b = 0; b < bits; b++) if ((i & (1 << b)) != 0) _rev[i] |= 1 << (bits - 1 - b);
            }
            for (var i = 0; i < n / 2; i++) { _cos[i] = MathF.Cos(2 * MathF.PI * i / n); _sin[i] = -MathF.Sin(2 * MathF.PI * i / n); }
            _edge = new int[bands + 1];
            for (var i = 0; i <= bands; i++)
            {
                var hz = 40 * Math.Pow(10000.0 / 40, (double)i / bands);
                _edge[i] = Math.Max(i == 0 ? 1 : _edge[i - 1] + 1, (int)Math.Round(hz * n / rate));
            }
        }

        public byte[] Compute(float[] ring, int pos, bool silent)
        {
            Array.Clear(_out);
            if (silent) return _out;
            for (var i = 0; i < _n; i++) { var r = _rev[i]; _re[r] = ring[(pos + i) % _n] * _window[i]; _im[r] = 0; }
            for (var len = 2; len <= _n; len <<= 1)
            {
                int half = len / 2, step = _n / len;
                for (var s = 0; s < _n; s += len)
                    for (int k = 0, w = 0; k < half; k++, w += step)
                    {
                        int a = s + k, b = a + half;
                        float xr = _re[b] * _cos[w] - _im[b] * _sin[w], xi = _re[b] * _sin[w] + _im[b] * _cos[w];
                        _re[b] = _re[a] - xr; _im[b] = _im[a] - xi; _re[a] += xr; _im[a] += xi;
                    }
            }
            float top = -90;
            Span<float> db = stackalloc float[_out.Length];
            for (var i = 0; i < _out.Length; i++)
            {
                float max = 0;
                for (var b = _edge[i]; b < _edge[i + 1] && b < _n / 2; b++) max = Math.Max(max, _re[b] * _re[b] + _im[b] * _im[b]);
                // Music falls off towards the treble; lift it so the high bands move too.
                db[i] = 10 * MathF.Log10(max * 16 / ((float)_n * _n) + 1e-9f) + i * 0.9f;
                top = Math.Max(top, db[i]);
            }
            _top = Math.Max(Math.Max(top, _top - 0.05f), -55);
            for (var i = 0; i < _out.Length; i++) _out[i] = (byte)Math.Clamp((db[i] - _top + 38) / 38 * 255, 0, 255);
            return _out;
        }
    }
}
