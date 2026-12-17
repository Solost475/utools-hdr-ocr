using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage;
using Windows.Storage.Streams;

namespace MingMouOcr
{
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private static bool _visualStylesEnabled;

        private static void EnablePerMonitorDpiV2()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
            try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }
            try { Console.InputEncoding = Encoding.UTF8; } catch { }
            EnablePerMonitorDpiV2();

            if (args.Length == 0)
            {
                WriteJson("{\"ok\":false,\"error\":\"Usage: serve | probe | capture <out.png> | test-capture <out.png> | ocr <in.png> [lang]\"}");
                return 1;
            }

            string cmd = args[0].ToLowerInvariant();
            if (cmd == "serve")
            {
                return RunServerLoop();
            }
            return DispatchCommand(args);
        }

        // Persistent zero-CPU stdin/stdout server mode: keeps CLR, JIT, LUTs, and WinRT OCR warm
        private static int RunServerLoop()
        {
            // Warm up basic static state once on startup
            try
            {
                var displays = DisplayColorConfig.QueryDisplays();
                foreach (var d in displays)
                {
                    if (d.HdrEnabled && d.SdrWhiteLevelRaw >= 1000)
                    {
                        DxgiHdrCapturer.WarmLut(d.SdrWhiteLevelRaw / 1000.0);
                        break;
                    }
                }
            }
            catch { }

            WriteJson("{\"ok\":true,\"ready\":true}");
            Console.Out.Flush();

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.Length == 0) continue;
                if (line == "quit" || line == "exit") break;

                // Tab-separated protocol: cmd\targ1\targ2
                string[] parts = line.Split('\t');
                DispatchCommand(parts);
                Console.Out.Flush();
            }
            return 0;
        }

        private static int DispatchCommand(string[] args)
        {
            string cmd = args[0].ToLowerInvariant();
            try
            {
                switch (cmd)
                {
                    case "probe":
                        return RunProbe();
                    case "capture":
                        if (args.Length < 2) return Fail("Missing output png path");
                        return RunInteractiveCapture(args[1]);
                    case "test-capture":
                        if (args.Length < 2) return Fail("Missing output png path");
                        return RunHeadlessCapture(args[1]);
                    case "ocr":
                        if (args.Length < 2) return Fail("Missing input image path");
                        string lang = args.Length >= 3 ? args[2] : "";
                        return RunWinRtOcr(args[1], lang);
                    case "dpapi-protect":
                        if (args.Length < 2) return Fail("Missing base64 payload");
                        return RunDpapiProtect(args[1]);
                    case "dpapi-unprotect":
                        if (args.Length < 2) return Fail("Missing base64 payload");
                        return RunDpapiUnprotect(args[1]);
                    default:
                        return Fail("Unknown command: " + cmd);
                }
            }
            catch (Exception ex)
            {
                return Fail(ex.GetType().Name + ": " + ex.Message);
            }
        }

        private static int Fail(string msg)
        {
            WriteJson("{\"ok\":false,\"error\":" + JsonStr(msg) + "}");
            return 1;
        }

        private static void WriteJson(string s)
        {
            Console.WriteLine(s);
        }

        private static int RunProbe()
        {
            var displays = DisplayColorConfig.QueryDisplays();
            var sb = new StringBuilder();
            sb.Append("{\"ok\":true,\"anyHdr\":");
            bool anyHdr = false;
            foreach (var d in displays) if (d.HdrEnabled) anyHdr = true;
            sb.Append(anyHdr ? "true" : "false");
            sb.Append(",\"displays\":[");
            for (int i = 0; i < displays.Count; i++)
            {
                var d = displays[i];
                if (i > 0) sb.Append(',');
                sb.Append('{');
                sb.Append("\"gdiName\":").Append(JsonStr(d.GdiDeviceName)).Append(',');
                sb.Append("\"friendlyName\":").Append(JsonStr(d.FriendlyName)).Append(',');
                sb.Append("\"hdrSupported\":").Append(d.HdrSupported ? "true" : "false").Append(',');
                sb.Append("\"hdrEnabled\":").Append(d.HdrEnabled ? "true" : "false").Append(',');
                sb.Append("\"bitsPerChannel\":").Append(d.BitsPerColorChannel).Append(',');
                sb.Append("\"sdrWhiteRaw\":").Append(d.SdrWhiteLevelRaw).Append(',');
                sb.Append("\"sdrWhiteNits\":").Append(d.SdrWhiteNits.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture));
                sb.Append('}');
            }
            sb.Append("],\"ocrLanguages\":[");
            try
            {
                var langs = OcrEngine.AvailableRecognizerLanguages;
                for (int i = 0; i < langs.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append("{\"tag\":").Append(JsonStr(langs[i].LanguageTag))
                      .Append(",\"name\":").Append(JsonStr(langs[i].DisplayName)).Append('}');
                }
            }
            catch { }
            sb.Append("]}");
            WriteJson(sb.ToString());
            return 0;
        }

        private static int RunHeadlessCapture(string outPath)
        {
            var sw = Stopwatch.StartNew();
            using (var cap = DxgiHdrCapturer.CaptureVirtualDesktop(false))
            {
                long captureMs = sw.ElapsedMilliseconds;
                string dir = Path.GetDirectoryName(Path.GetFullPath(outPath));
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                cap.Bitmap.Save(outPath, ImageFormat.Png);
                long totalMs = sw.ElapsedMilliseconds;

                var sb = new StringBuilder();
                sb.Append("{\"ok\":true,\"path\":").Append(JsonStr(outPath))
                  .Append(",\"width\":").Append(cap.Bitmap.Width)
                  .Append(",\"height\":").Append(cap.Bitmap.Height)
                  .Append(",\"usedHdrToneMap\":").Append(cap.UsedHdrToneMap ? "true" : "false")
                  .Append(",\"method\":").Append(JsonStr(cap.MethodSummary))
                  .Append(",\"sdrWhiteNits\":").Append(cap.MaxSdrWhiteNits.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture))
                  .Append(",\"captureMs\":").Append(captureMs)
                  .Append(",\"totalMs\":").Append(totalMs)
                  .Append('}');
                WriteJson(sb.ToString());
            }
            return 0;
        }

        private static int RunInteractiveCapture(string outPath)
        {
            if (!_visualStylesEnabled)
            {
                Application.EnableVisualStyles();
                _visualStylesEnabled = true;
            }

            var sw = Stopwatch.StartNew();
            using (var cap = DxgiHdrCapturer.CaptureVirtualDesktop(true))
            {
                long captureMs = sw.ElapsedMilliseconds;
                using (var form = new SelectionOverlayForm(cap))
                {
                    form.ShowDialog();
                    if (!form.Confirmed || form.SelectedRect.Width < 2 || form.SelectedRect.Height < 2)
                    {
                        WriteJson("{\"ok\":true,\"cancelled\":true,\"captureMs\":" + captureMs + "}");
                        return 0;
                    }

                    Rectangle r = form.SelectedRect;
                    r.Intersect(new Rectangle(0, 0, cap.Bitmap.Width, cap.Bitmap.Height));
                    if (r.Width < 2 || r.Height < 2)
                    {
                        WriteJson("{\"ok\":true,\"cancelled\":true,\"captureMs\":" + captureMs + "}");
                        return 0;
                    }

                    string dir = Path.GetDirectoryName(Path.GetFullPath(outPath));
                    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);

                    using (var cropped = cap.Bitmap.Clone(r, PixelFormat.Format32bppArgb))
                    {
                        cropped.Save(outPath, ImageFormat.Png);
                    }

                    int absX = cap.VirtualBounds.Left + r.Left;
                    int absY = cap.VirtualBounds.Top + r.Top;
                    var sb = new StringBuilder();
                    sb.Append("{\"ok\":true,\"cancelled\":false")
                      .Append(",\"path\":").Append(JsonStr(outPath))
                      .Append(",\"x\":").Append(absX)
                      .Append(",\"y\":").Append(absY)
                      .Append(",\"width\":").Append(r.Width)
                      .Append(",\"height\":").Append(r.Height)
                      .Append(",\"usedHdrToneMap\":").Append(cap.UsedHdrToneMap ? "true" : "false")
                      .Append(",\"method\":").Append(JsonStr(cap.MethodSummary))
                      .Append(",\"sdrWhiteNits\":").Append(cap.MaxSdrWhiteNits.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture))
                      .Append(",\"captureMs\":").Append(captureMs)
                      .Append('}');
                    WriteJson(sb.ToString());
                    return 0;
                }
            }
        }

        private static string _cachedOcrLangTag = "";
        private static OcrEngine _cachedOcrEngine;

        private static T WaitWinRt<T>(Windows.Foundation.IAsyncOperation<T> op)
        {
            var mre = new ManualResetEventSlim(false);
            op.Completed = (info, status) => mre.Set();
            if (op.Status == Windows.Foundation.AsyncStatus.Started) mre.Wait();
            return op.GetResults();
        }

        private static OcrEngine GetOrCreateOcrEngine(string requestedLang, out string usedLang)
        {
            string key = requestedLang ?? "";
            if (_cachedOcrEngine != null && string.Equals(_cachedOcrLangTag, key, StringComparison.OrdinalIgnoreCase))
            {
                usedLang = _cachedOcrEngine.RecognizerLanguage.LanguageTag;
                return _cachedOcrEngine;
            }

            OcrEngine engine = null;
            usedLang = "";
            if (!string.IsNullOrWhiteSpace(requestedLang))
            {
                try
                {
                    var lang = new Language(requestedLang);
                    if (OcrEngine.IsLanguageSupported(lang))
                    {
                        engine = OcrEngine.TryCreateFromLanguage(lang);
                        usedLang = lang.LanguageTag;
                    }
                }
                catch { }
            }
            if (engine == null)
            {
                var available = OcrEngine.AvailableRecognizerLanguages;
                foreach (var l in available)
                {
                    if (l.LanguageTag.StartsWith("zh", StringComparison.OrdinalIgnoreCase))
                    {
                        engine = OcrEngine.TryCreateFromLanguage(l);
                        if (engine != null) { usedLang = l.LanguageTag; break; }
                    }
                }
            }
            if (engine == null)
            {
                engine = OcrEngine.TryCreateFromUserProfileLanguages();
                usedLang = engine != null ? engine.RecognizerLanguage.LanguageTag : "unknown";
            }

            if (engine != null)
            {
                _cachedOcrLangTag = key;
                _cachedOcrEngine = engine;
            }
            return engine;
        }

        private static int RunWinRtOcr(string imagePath, string requestedLang)
        {
            string fullPath = Path.GetFullPath(imagePath);
            if (!File.Exists(fullPath)) return Fail("Image file not found: " + fullPath);
            WriteJson(RunWinRtOcrSync(fullPath, requestedLang));
            return 0;
        }

        private static int RunDpapiProtect(string plainBase64)
        {
            byte[] plain = Convert.FromBase64String(plainBase64);
            byte[] enc = ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser);
            WriteJson("{\"ok\":true,\"data\":" + JsonStr(Convert.ToBase64String(enc)) + "}");
            return 0;
        }

        private static int RunDpapiUnprotect(string encBase64)
        {
            byte[] enc = Convert.FromBase64String(encBase64);
            byte[] plain = ProtectedData.Unprotect(enc, null, DataProtectionScope.CurrentUser);
            WriteJson("{\"ok\":true,\"data\":" + JsonStr(Convert.ToBase64String(plain)) + "}");
            return 0;
        }

        private static string RunWinRtOcrSync(string fullPath, string requestedLang)
        {
            string usedLang;
            OcrEngine engine = GetOrCreateOcrEngine(requestedLang, out usedLang);
            if (engine == null)
            {
                return "{\"ok\":false,\"error\":\"Windows OCR engine unavailable (no language pack installed)\"}";
            }

            StorageFile file = WaitWinRt(StorageFile.GetFileFromPathAsync(fullPath));
            using (IRandomAccessStream stream = WaitWinRt(file.OpenAsync(FileAccessMode.Read)))
            {
                BitmapDecoder decoder = WaitWinRt(BitmapDecoder.CreateAsync(stream));
                using (SoftwareBitmap softBmp = WaitWinRt(decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied)))
                {
                    OcrResult result = WaitWinRt(engine.RecognizeAsync(softBmp));
                    var sb = new StringBuilder();
                    var allLines = new List<string>();
                    sb.Append("{\"ok\":true,\"engine\":\"windows-ocr\",\"language\":").Append(JsonStr(usedLang));
                    sb.Append(",\"imageWidth\":").Append(softBmp.PixelWidth);
                    sb.Append(",\"imageHeight\":").Append(softBmp.PixelHeight);
                    sb.Append(",\"lines\":[");

                    for (int i = 0; i < result.Lines.Count; i++)
                    {
                        var line = result.Lines[i];
                        string cleaned = CleanCjkSpacing(line.Text);
                        allLines.Add(cleaned);

                        double minX = double.MaxValue, minY = double.MaxValue;
                        double maxX = 0, maxY = 0;
                        if (i > 0) sb.Append(',');
                        sb.Append("{\"text\":").Append(JsonStr(cleaned)).Append(",\"words\":[");
                        for (int w = 0; w < line.Words.Count; w++)
                        {
                            var word = line.Words[w];
                            var r = word.BoundingRect;
                            if (r.X < minX) minX = r.X;
                            if (r.Y < minY) minY = r.Y;
                            if (r.X + r.Width > maxX) maxX = r.X + r.Width;
                            if (r.Y + r.Height > maxY) maxY = r.Y + r.Height;
                            if (w > 0) sb.Append(',');
                            sb.Append("{\"text\":").Append(JsonStr(word.Text))
                              .Append(",\"x\":").Append(Math.Round(r.X))
                              .Append(",\"y\":").Append(Math.Round(r.Y))
                              .Append(",\"w\":").Append(Math.Round(r.Width))
                              .Append(",\"h\":").Append(Math.Round(r.Height)).Append('}');
                        }
                        if (minX == double.MaxValue) { minX = 0; minY = 0; }
                        sb.Append("],\"x\":").Append(Math.Round(minX))
                          .Append(",\"y\":").Append(Math.Round(minY))
                          .Append(",\"w\":").Append(Math.Round(Math.Max(0, maxX - minX)))
                          .Append(",\"h\":").Append(Math.Round(Math.Max(0, maxY - minY))).Append('}');
                    }
                    sb.Append("],\"text\":").Append(JsonStr(string.Join("\n", allLines))).Append('}');
                    return sb.ToString();
                }
            }
        }

        private static readonly Regex CjkSpaceRegex = new Regex(
            @"(?<=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u3400-\u4dbf])\s+(?=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u3400-\u4dbf])",
            RegexOptions.Compiled);

        private static string CleanCjkSpacing(string input)
        {
            if (string.IsNullOrEmpty(input)) return "";
            string s = CjkSpaceRegex.Replace(input, "");
            s = Regex.Replace(s, @"\s+([，。！？；：、）】》」』])", "$1");
            s = Regex.Replace(s, @"([（【《「『])\s+", "$1");
            return s.Trim();
        }

        internal static string JsonStr(string s)
        {
            if (s == null) return "null";
            var sb = new StringBuilder(s.Length + 2);
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }
    }

    // ==================== DisplayConfig HDR & SDRWhiteLevel ====================
    internal sealed class DisplayHdrRecord
    {
        public string GdiDeviceName = "";
        public string FriendlyName = "";
        public bool HdrSupported;
        public bool HdrEnabled;
        public uint BitsPerColorChannel;
        public uint SdrWhiteLevelRaw = 1000;
        public double SdrWhiteNits = 80.0;
    }

    internal static class DisplayColorConfig
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct LUID { public uint LowPart; public int HighPart; }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_PATH_SOURCE_INFO
        {
            public LUID adapterId; public uint id; public uint modeInfoIdx; public uint statusFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_RATIONAL { public uint Numerator; public uint Denominator; }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_PATH_TARGET_INFO
        {
            public LUID adapterId; public uint id; public uint modeInfoIdx; public uint outputTechnology;
            public uint rotation; public uint scaling; public DISPLAYCONFIG_RATIONAL refreshRate;
            public uint scanLineOrdering;
            [MarshalAs(UnmanagedType.Bool)] public bool targetAvailable;
            public uint statusFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_PATH_INFO
        {
            public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
            public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
            public uint flags;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_MODE_INFO
        {
            public uint infoType; public uint id; public LUID adapterId;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 48)]
            public byte[] info;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_DEVICE_INFO_HEADER
        {
            public int type; public uint size; public LUID adapterId; public uint id;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct DISPLAYCONFIG_SOURCE_DEVICE_NAME
        {
            public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string viewGdiDeviceName;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct DISPLAYCONFIG_TARGET_DEVICE_NAME
        {
            public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
            public uint flags; public uint outputTechnology; public ushort edidManufactureId;
            public ushort edidProductCodeId; public uint connectorInstance;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string monitorFriendlyDeviceName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string monitorDevicePath;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO
        {
            public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
            public uint value;
            public int colorEncoding;
            public uint bitsPerColorChannel;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2
        {
            public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
            public uint value;
            public int colorEncoding;
            public uint bitsPerColorChannel;
            public int activeColorMode;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DISPLAYCONFIG_SDR_WHITE_LEVEL
        {
            public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
            public uint SDRWhiteLevel;
        }

        [DllImport("user32.dll")]
        private static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPathArrayElements, out uint numModeInfoArrayElements);

        [DllImport("user32.dll")]
        private static extern int QueryDisplayConfig(uint flags, ref uint numPathArrayElements,
            [Out] DISPLAYCONFIG_PATH_INFO[] pathArray, ref uint numModeInfoArrayElements,
            [Out] DISPLAYCONFIG_MODE_INFO[] modeInfoArray, IntPtr currentTopologyId);

        [DllImport("user32.dll")]
        private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DEVICE_NAME req);
        [DllImport("user32.dll")]
        private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_TARGET_DEVICE_NAME req);
        [DllImport("user32.dll")]
        private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO req);
        [DllImport("user32.dll")]
        private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2 req);
        [DllImport("user32.dll")]
        private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SDR_WHITE_LEVEL req);

        public static List<DisplayHdrRecord> QueryDisplays()
        {
            var list = new List<DisplayHdrRecord>();
            uint pathCount, modeCount;
            if (GetDisplayConfigBufferSizes(2, out pathCount, out modeCount) != 0)
                return list;

            var paths = new DISPLAYCONFIG_PATH_INFO[pathCount];
            var modes = new DISPLAYCONFIG_MODE_INFO[modeCount];
            if (QueryDisplayConfig(2, ref pathCount, paths, ref modeCount, modes, IntPtr.Zero) != 0)
                return list;

            for (int i = 0; i < pathCount; i++)
            {
                var p = paths[i];
                var rec = new DisplayHdrRecord();

                var src = new DISPLAYCONFIG_SOURCE_DEVICE_NAME();
                src.header.type = 1;
                src.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DEVICE_NAME));
                src.header.adapterId = p.sourceInfo.adapterId;
                src.header.id = p.sourceInfo.id;
                if (DisplayConfigGetDeviceInfo(ref src) == 0)
                    rec.GdiDeviceName = src.viewGdiDeviceName ?? "";

                var tgt = new DISPLAYCONFIG_TARGET_DEVICE_NAME();
                tgt.header.type = 2;
                tgt.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME));
                tgt.header.adapterId = p.targetInfo.adapterId;
                tgt.header.id = p.targetInfo.id;
                if (DisplayConfigGetDeviceInfo(ref tgt) == 0)
                    rec.FriendlyName = tgt.monitorFriendlyDeviceName ?? "";

                var adv = new DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO();
                adv.header.type = 9;
                adv.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO));
                adv.header.adapterId = p.targetInfo.adapterId;
                adv.header.id = p.targetInfo.id;
                if (DisplayConfigGetDeviceInfo(ref adv) == 0)
                {
                    rec.HdrSupported = (adv.value & 1) != 0;
                    rec.HdrEnabled = (adv.value & 2) != 0;
                    rec.BitsPerColorChannel = adv.bitsPerColorChannel;
                }

                var adv2 = new DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2();
                adv2.header.type = 15;
                adv2.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2));
                adv2.header.adapterId = p.targetInfo.adapterId;
                adv2.header.id = p.targetInfo.id;
                if (DisplayConfigGetDeviceInfo(ref adv2) == 0)
                {
                    rec.HdrEnabled = (adv2.activeColorMode == 2);
                    if (adv2.bitsPerColorChannel > 0) rec.BitsPerColorChannel = adv2.bitsPerColorChannel;
                }

                var sdr = new DISPLAYCONFIG_SDR_WHITE_LEVEL();
                sdr.header.type = 11;
                sdr.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SDR_WHITE_LEVEL));
                sdr.header.adapterId = p.targetInfo.adapterId;
                sdr.header.id = p.targetInfo.id;
                if (DisplayConfigGetDeviceInfo(ref sdr) == 0 && sdr.SDRWhiteLevel >= 1000)
                {
                    rec.SdrWhiteLevelRaw = sdr.SDRWhiteLevel;
                    rec.SdrWhiteNits = (sdr.SDRWhiteLevel / 1000.0) * 80.0;
                }

                list.Add(rec);
            }
            return list;
        }
    }

    // ==================== DXGI 1.5 FP16 HDR Screen Capture ====================
    internal sealed class DesktopCaptureResult : IDisposable
    {
        public Bitmap Bitmap;
        public Bitmap DimmedBitmap;
        public Rectangle VirtualBounds;
        public bool UsedHdrToneMap;
        public string MethodSummary = "";
        public double MaxSdrWhiteNits = 80.0;

        public void Dispose()
        {
            if (DimmedBitmap != null) { DimmedBitmap.Dispose(); DimmedBitmap = null; }
            if (Bitmap != null) { Bitmap.Dispose(); Bitmap = null; }
        }
    }

    internal static class DxgiHdrCapturer
    {
        private static readonly Guid IID_IDXGIFactory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        private static readonly Guid IID_IDXGIOutput1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
        private static readonly Guid IID_IDXGIOutput5 = new Guid("80A07424-AB52-42EB-833C-0C42FD282D98");
        private static readonly Guid IID_ID3D11Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");

        private const uint DXGI_FORMAT_R16G16B16A16_FLOAT = 10;
        private const uint DXGI_FORMAT_B8G8R8A8_UNORM = 87;
        private const int DXGI_ERROR_NOT_FOUND = unchecked((int)0x887A0002);
        private const int DXGI_ERROR_WAIT_TIMEOUT = unchecked((int)0x887A0027);

        // Cached LUT pair keyed by sdrWhiteRatio (zero recomputation across captures)
        private static double _cachedLutRatio = -1.0;
        private static byte[] _cachedLut;
        private static byte[] _cachedDimmedLut;
        private static readonly byte[] SrgbLinearDimLut = BuildSrgbLinearDimLut(0.55);

        private static byte[] BuildSrgbLinearDimLut(double linearFactor)
        {
            byte[] t = new byte[256];
            for (int i = 0; i < 256; i++)
            {
                double s = i / 255.0;
                double lin = s <= 0.04045 ? (s / 12.92) : Math.Pow((s + 0.055) / 1.055, 2.4);
                double dl = lin * linearFactor;
                double ds = dl <= 0.0031308 ? (12.92 * dl) : (1.055 * Math.Pow(dl, 1.0 / 2.4) - 0.055);
                int v = (int)(ds * 255.0 + 0.5);
                t[i] = (byte)(v > 255 ? 255 : (v < 0 ? 0 : v));
            }
            return t;
        }

        [DllImport("dxgi.dll")]
        private static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);

        [DllImport("user32.dll")]
        private static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);

        [DllImport("d3d11.dll")]
        private static extern int D3D11CreateDevice(
            IntPtr pAdapter,
            int driverType,
            IntPtr software,
            uint flags,
            [In] uint[] featureLevels,
            uint featureLevelsCount,
            uint sdkVersion,
            out IntPtr ppDevice,
            out uint pFeatureLevel,
            out IntPtr ppImmediateContext);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct DXGI_OUTPUT_DESC
        {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string DeviceName;
            public RECT DesktopCoordinates;
            public int AttachedToDesktop;
            public int Rotation;
            public IntPtr Monitor;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DXGI_OUTDUPL_POINTER_POSITION { public int X, Y; public int Visible; }

        [StructLayout(LayoutKind.Sequential)]
        private struct DXGI_OUTDUPL_FRAME_INFO
        {
            public long LastPresentTime;
            public long LastMouseUpdateTime;
            public uint AccumulatedFrames;
            public int RectsCoalesced;
            public int ProtectedContentMaskedOut;
            public DXGI_OUTDUPL_POINTER_POSITION PointerPosition;
            public uint TotalMetadataBufferSize;
            public uint PointerShapeBufferSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DXGI_SAMPLE_DESC { public uint Count, Quality; }

        [StructLayout(LayoutKind.Sequential)]
        private struct D3D11_TEXTURE2D_DESC
        {
            public uint Width;
            public uint Height;
            public uint MipLevels;
            public uint ArraySize;
            public uint Format;
            public DXGI_SAMPLE_DESC SampleDesc;
            public uint Usage;
            public uint BindFlags;
            public uint CPUAccessFlags;
            public uint MiscFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct D3D11_MAPPED_SUBRESOURCE
        {
            public IntPtr pData;
            public uint RowPitch;
            public uint DepthPitch;
        }

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int EnumAdapters1Del(IntPtr self, uint index, out IntPtr adapter);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int EnumOutputsDel(IntPtr self, uint index, out IntPtr output);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int OutputGetDescDel(IntPtr self, out DXGI_OUTPUT_DESC desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int DuplicateOutputDel(IntPtr self, IntPtr device, out IntPtr dupl);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int DuplicateOutput1Del(IntPtr self, IntPtr device, uint flags, uint fmtCount, [In] uint[] formats, out IntPtr dupl);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int AcquireNextFrameDel(IntPtr self, uint timeoutMs, out DXGI_OUTDUPL_FRAME_INFO info, out IntPtr resource);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int ReleaseFrameDel(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate void TexGetDescDel(IntPtr self, out D3D11_TEXTURE2D_DESC desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CreateTexture2DDel(IntPtr self, ref D3D11_TEXTURE2D_DESC desc, IntPtr initData, out IntPtr tex);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate void CopyResourceDel(IntPtr self, IntPtr dst, IntPtr src);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int MapDel(IntPtr self, IntPtr res, uint subres, uint mapType, uint mapFlags, out D3D11_MAPPED_SUBRESOURCE mapped);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate void UnmapDel(IntPtr self, IntPtr res, uint subres);

        private static T GetVtbl<T>(IntPtr comObj, int slot) where T : class
        {
            IntPtr vtbl = Marshal.ReadIntPtr(comObj);
            IntPtr fnPtr = Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(fnPtr, typeof(T));
        }

        private static void SafeRelease(ref IntPtr ptr)
        {
            if (ptr != IntPtr.Zero)
            {
                Marshal.Release(ptr);
                ptr = IntPtr.Zero;
            }
        }

        public static void WarmLut(double sdrWhiteRatio)
        {
            byte[] a, b;
            GetOrBuildLuts(sdrWhiteRatio, out a, out b);
        }

        private static void GetOrBuildLuts(double sdrWhiteRatio, out byte[] lut, out byte[] dimmedLut)
        {
            if (sdrWhiteRatio < 0.5) sdrWhiteRatio = 1.0;
            if (_cachedLut != null && Math.Abs(_cachedLutRatio - sdrWhiteRatio) < 0.0001)
            {
                lut = _cachedLut;
                dimmedLut = _cachedDimmedLut;
                return;
            }

            double invScale = 1.0 / sdrWhiteRatio;
            lut = new byte[65536];
            dimmedLut = new byte[65536];

            // Negative half-floats (32768..65535) stay 0
            for (int h = 0; h < 32768; h++)
            {
                float f = FastPositiveHalfToFloat(h);
                if (float.IsNaN(f) || f <= 0f) continue;

                double linear = f * invScale;
                double clamped = linear >= 1.0 ? 1.0 : linear;
                byte b;
                if (clamped >= 1.0)
                {
                    b = 255;
                }
                else
                {
                    double srgb = clamped <= 0.0031308
                        ? 12.92 * clamped
                        : 1.055 * Math.Pow(clamped, 1.0 / 2.4) - 0.055;
                    int v = (int)(srgb * 255.0 + 0.5);
                    b = (byte)(v > 255 ? 255 : (v < 0 ? 0 : v));
                }
                lut[h] = b;

                // Hue-preserving linear-light neutral dimming (55% linear luminance -> zero color/saturation shift)
                double dimLin = clamped * 0.55;
                double dimSrgb = dimLin <= 0.0031308
                    ? 12.92 * dimLin
                    : 1.055 * Math.Pow(dimLin, 1.0 / 2.4) - 0.055;
                int dv = (int)(dimSrgb * 255.0 + 0.5);
                dimmedLut[h] = (byte)(dv > 255 ? 255 : (dv < 0 ? 0 : dv));
            }

            _cachedLutRatio = sdrWhiteRatio;
            _cachedLut = lut;
            _cachedDimmedLut = dimmedLut;
        }

        private static unsafe float FastPositiveHalfToFloat(int h)
        {
            int exp = (h >> 10) & 0x1f;
            int mant = h & 0x3ff;
            uint bits;
            if (exp == 0)
            {
                if (mant == 0) return 0f;
                int e = -1;
                int m = mant;
                do { e++; m <<= 1; } while ((m & 0x400) == 0);
                mant = m & 0x3ff;
                bits = (uint)((127 - 15 - e) << 23) | (uint)(mant << 13);
            }
            else if (exp == 31)
            {
                bits = 0x7f800000u | (uint)(mant << 13);
            }
            else
            {
                bits = (uint)((exp + (127 - 15)) << 23) | (uint)(mant << 13);
            }
            return *(float*)&bits;
        }

        private sealed class CapturedMonitor
        {
            public Rectangle Rect;
            public Bitmap Bitmap;
            public Bitmap DimmedBitmap;
            public bool UsedFp16;
            public string Label;
        }

        public static DesktopCaptureResult CaptureVirtualDesktop(bool buildDimmed)
        {
            var hdrList = DisplayColorConfig.QueryDisplays();
            var hdrMap = new Dictionary<string, DisplayHdrRecord>(StringComparer.OrdinalIgnoreCase);
            foreach (var h in hdrList)
            {
                if (!string.IsNullOrEmpty(h.GdiDeviceName)) hdrMap[h.GdiDeviceName] = h;
            }

            Rectangle vBounds = SystemInformation.VirtualScreen;
            if (vBounds.Width <= 0 || vBounds.Height <= 0)
                vBounds = Screen.PrimaryScreen.Bounds;

            var captured = new List<CapturedMonitor>();
            double maxNits = 80.0;

            IntPtr factory = IntPtr.Zero;
            Guid factoryGuid = IID_IDXGIFactory1;
            int hrFactory = CreateDXGIFactory1(ref factoryGuid, out factory);

            if (hrFactory == 0 && factory != IntPtr.Zero)
            {
                try
                {
                    var enumAdapters1 = GetVtbl<EnumAdapters1Del>(factory, 12);
                    for (uint aIdx = 0; ; aIdx++)
                    {
                        IntPtr adapter = IntPtr.Zero;
                        int hrA = enumAdapters1(factory, aIdx, out adapter);
                        if (hrA == DXGI_ERROR_NOT_FOUND || hrA < 0 || adapter == IntPtr.Zero) break;

                        try
                        {
                            var enumOutputs = GetVtbl<EnumOutputsDel>(adapter, 7);
                            for (uint oIdx = 0; ; oIdx++)
                            {
                                IntPtr output = IntPtr.Zero;
                                int hrO = enumOutputs(adapter, oIdx, out output);
                                if (hrO == DXGI_ERROR_NOT_FOUND || hrO < 0 || output == IntPtr.Zero) break;

                                try
                                {
                                    var getDesc = GetVtbl<OutputGetDescDel>(output, 7);
                                    DXGI_OUTPUT_DESC desc;
                                    if (getDesc(output, out desc) < 0 || desc.AttachedToDesktop == 0) continue;

                                    int monW = desc.DesktopCoordinates.Right - desc.DesktopCoordinates.Left;
                                    int monH = desc.DesktopCoordinates.Bottom - desc.DesktopCoordinates.Top;
                                    if (monW <= 0 || monH <= 0) continue;

                                    DisplayHdrRecord hdrRec;
                                    hdrMap.TryGetValue(desc.DeviceName ?? "", out hdrRec);
                                    double sdrRatio = (hdrRec != null && hdrRec.SdrWhiteLevelRaw >= 1000)
                                        ? (hdrRec.SdrWhiteLevelRaw / 1000.0)
                                        : 1.0;
                                    if (hdrRec != null && hdrRec.SdrWhiteNits > maxNits) maxNits = hdrRec.SdrWhiteNits;

                                    bool usedFp16;
                                    Bitmap monDimmed;
                                    Bitmap monBmp = CaptureSingleOutputDxgi(adapter, output, sdrRatio, buildDimmed, out usedFp16, out monDimmed);
                                    if (monBmp != null)
                                    {
                                        captured.Add(new CapturedMonitor
                                        {
                                            Rect = new Rectangle(desc.DesktopCoordinates.Left, desc.DesktopCoordinates.Top, monW, monH),
                                            Bitmap = monBmp,
                                            DimmedBitmap = monDimmed,
                                            UsedFp16 = usedFp16,
                                            Label = (desc.DeviceName ?? "OUT") + ":" + (usedFp16 ? "DXGI-FP16-HDR" : "DXGI-BGRA")
                                        });
                                    }
                                }
                                finally { SafeRelease(ref output); }
                            }
                        }
                        finally { SafeRelease(ref adapter); }
                    }
                }
                finally { SafeRelease(ref factory); }
            }

            // Fast zero-copy path for single-monitor desktops (avoids extra 33MB 4K GDI+ blit!)
            if (captured.Count == 1 && captured[0].Rect == vBounds)
            {
                var c = captured[0];
                return new DesktopCaptureResult
                {
                    Bitmap = c.Bitmap,
                    DimmedBitmap = c.DimmedBitmap,
                    VirtualBounds = vBounds,
                    UsedHdrToneMap = c.UsedFp16,
                    MethodSummary = c.Label,
                    MaxSdrWhiteNits = maxNits
                };
            }

            // Multi-monitor or GDI fallback compositing
            var finalBmp = new Bitmap(vBounds.Width, vBounds.Height, PixelFormat.Format32bppArgb);
            Bitmap finalDim = buildDimmed ? new Bitmap(vBounds.Width, vBounds.Height, PixelFormat.Format32bppArgb) : null;
            var methods = new List<string>();
            bool anyToneMap = false;

            using (Graphics g = Graphics.FromImage(finalBmp))
            {
                g.Clear(Color.Black);
                g.CompositingMode = CompositingMode.SourceCopy;
                Graphics gd = finalDim != null ? Graphics.FromImage(finalDim) : null;
                try
                {
                    if (gd != null) { gd.Clear(Color.Black); gd.CompositingMode = CompositingMode.SourceCopy; }

                    if (captured.Count > 0)
                    {
                        foreach (var c in captured)
                        {
                            int dx = c.Rect.Left - vBounds.Left;
                            int dy = c.Rect.Top - vBounds.Top;
                            g.DrawImageUnscaled(c.Bitmap, dx, dy);
                            if (gd != null && c.DimmedBitmap != null) gd.DrawImageUnscaled(c.DimmedBitmap, dx, dy);
                            if (c.UsedFp16) anyToneMap = true;
                            methods.Add(c.Label);
                            c.Bitmap.Dispose();
                            if (c.DimmedBitmap != null) c.DimmedBitmap.Dispose();
                        }
                    }
                    else
                    {
                        g.CopyFromScreen(vBounds.Left, vBounds.Top, 0, 0, vBounds.Size, CopyPixelOperation.SourceCopy);
                        if (gd != null)
                        {
                            gd.DrawImageUnscaled(finalBmp, 0, 0);
                            gd.CompositingMode = CompositingMode.SourceOver;
                            using (var br = new SolidBrush(Color.FromArgb(95, 0, 0, 0)))
                                gd.FillRectangle(br, 0, 0, vBounds.Width, vBounds.Height);
                        }
                        methods.Add("GDI-Fallback");
                    }
                }
                finally { if (gd != null) gd.Dispose(); }
            }

            return new DesktopCaptureResult
            {
                Bitmap = finalBmp,
                DimmedBitmap = finalDim,
                VirtualBounds = vBounds,
                UsedHdrToneMap = anyToneMap,
                MethodSummary = string.Join(",", methods.ToArray()),
                MaxSdrWhiteNits = maxNits
            };
        }

        private static Bitmap CaptureSingleOutputDxgi(
            IntPtr adapter,
            IntPtr output,
            double sdrWhiteRatio,
            bool buildDimmed,
            out bool usedFp16,
            out Bitmap dimmedBmp)
        {
            usedFp16 = false;
            dimmedBmp = null;
            IntPtr device = IntPtr.Zero;
            IntPtr context = IntPtr.Zero;
            IntPtr output5 = IntPtr.Zero;
            IntPtr output1 = IntPtr.Zero;
            IntPtr dupl = IntPtr.Zero;
            IntPtr desktopRes = IntPtr.Zero;
            IntPtr desktopTex = IntPtr.Zero;
            IntPtr stagingTex = IntPtr.Zero;
            bool frameAcquired = false;

            try
            {
                uint[] fls = new uint[] { 0xb100, 0xb000, 0xa100, 0xa000 };
                uint flOut;
                int hr = D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0, fls, (uint)fls.Length, 7, out device, out flOut, out context);
                if (hr < 0 || device == IntPtr.Zero || context == IntPtr.Zero) return null;

                Guid g5 = IID_IDXGIOutput5;
                if (Marshal.QueryInterface(output, ref g5, out output5) == 0 && output5 != IntPtr.Zero)
                {
                    var dup1 = GetVtbl<DuplicateOutput1Del>(output5, 26);
                    uint[] formats = new uint[] { DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM };
                    hr = dup1(output5, device, 0, (uint)formats.Length, formats, out dupl);
                }
                else hr = -1;

                if (hr < 0 || dupl == IntPtr.Zero)
                {
                    Guid g1 = IID_IDXGIOutput1;
                    if (Marshal.QueryInterface(output, ref g1, out output1) == 0 && output1 != IntPtr.Zero)
                    {
                        var dup0 = GetVtbl<DuplicateOutputDel>(output1, 22);
                        hr = dup0(output1, device, out dupl);
                    }
                }

                if (hr < 0 || dupl == IntPtr.Zero) return null;

                var acquire = GetVtbl<AcquireNextFrameDel>(dupl, 8);
                var releaseFrame = GetVtbl<ReleaseFrameDel>(dupl, 14);

                DXGI_OUTDUPL_FRAME_INFO frameInfo;
                // Low-latency frame acquisition: short initial timeout + immediate zero-delta nudge if static
                for (int attempt = 0; attempt < 8; attempt++)
                {
                    uint timeout = attempt == 0 ? 12u : 40u;
                    hr = acquire(dupl, timeout, out frameInfo, out desktopRes);
                    if (hr == 0 && desktopRes != IntPtr.Zero)
                    {
                        if (frameInfo.LastPresentTime != 0 || frameInfo.AccumulatedFrames > 0 || attempt >= 5)
                        {
                            frameAcquired = true;
                            break;
                        }
                        SafeRelease(ref desktopRes);
                        try { releaseFrame(dupl); } catch { }
                        try { mouse_event(0x0001, 0, 0, 0, UIntPtr.Zero); } catch { }
                        continue;
                    }
                    if (hr == DXGI_ERROR_WAIT_TIMEOUT)
                    {
                        try { mouse_event(0x0001, 0, 0, 0, UIntPtr.Zero); } catch { }
                        continue;
                    }
                    return null;
                }
                if (!frameAcquired) return null;

                Guid gTex = IID_ID3D11Texture2D;
                if (Marshal.QueryInterface(desktopRes, ref gTex, out desktopTex) != 0 || desktopTex == IntPtr.Zero)
                    return null;

                var getTexDesc = GetVtbl<TexGetDescDel>(desktopTex, 10);
                D3D11_TEXTURE2D_DESC texDesc;
                getTexDesc(desktopTex, out texDesc);

                D3D11_TEXTURE2D_DESC stageDesc = texDesc;
                stageDesc.Usage = 3;
                stageDesc.BindFlags = 0;
                stageDesc.CPUAccessFlags = 0x20000;
                stageDesc.MiscFlags = 0;

                var createTex = GetVtbl<CreateTexture2DDel>(device, 5);
                if (createTex(device, ref stageDesc, IntPtr.Zero, out stagingTex) < 0 || stagingTex == IntPtr.Zero)
                    return null;

                var copyRes = GetVtbl<CopyResourceDel>(context, 47);
                copyRes(context, stagingTex, desktopTex);

                var mapFn = GetVtbl<MapDel>(context, 14);
                var unmapFn = GetVtbl<UnmapDel>(context, 15);
                D3D11_MAPPED_SUBRESOURCE mapped;
                if (mapFn(context, stagingTex, 0, 1, 0, out mapped) < 0)
                    return null;

                try
                {
                    int w = (int)texDesc.Width;
                    int h = (int)texDesc.Height;
                    if (texDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)
                    {
                        usedFp16 = true;
                        return ConvertFp16Dual(mapped.pData, (int)mapped.RowPitch, w, h, sdrWhiteRatio, buildDimmed, out dimmedBmp);
                    }
                    else if (texDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM)
                    {
                        usedFp16 = false;
                        return CopyBgra8Dual(mapped.pData, (int)mapped.RowPitch, w, h, buildDimmed, out dimmedBmp);
                    }
                    return null;
                }
                finally
                {
                    unmapFn(context, stagingTex, 0);
                }
            }
            finally
            {
                if (frameAcquired && dupl != IntPtr.Zero)
                {
                    try { GetVtbl<ReleaseFrameDel>(dupl, 14)(dupl); } catch { }
                }
                SafeRelease(ref stagingTex);
                SafeRelease(ref desktopTex);
                SafeRelease(ref desktopRes);
                SafeRelease(ref dupl);
                SafeRelease(ref output1);
                SafeRelease(ref output5);
                SafeRelease(ref context);
                SafeRelease(ref device);
            }
        }

        private static unsafe Bitmap ConvertFp16Dual(
            IntPtr srcPtr, int srcPitch, int width, int height,
            double sdrWhiteRatio, bool buildDimmed, out Bitmap dimmedBmp)
        {
            byte[] lut, dimLut;
            GetOrBuildLuts(sdrWhiteRatio, out lut, out dimLut);

            var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            dimmedBmp = buildDimmed ? new Bitmap(width, height, PixelFormat.Format32bppArgb) : null;

            var bd = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            BitmapData bdDim = dimmedBmp != null
                ? dimmedBmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb)
                : null;

            try
            {
                byte* srcBase = (byte*)srcPtr.ToPointer();
                byte* dstBase = (byte*)bd.Scan0.ToPointer();
                int dstStride = bd.Stride;
                byte* dimBase = bdDim != null ? (byte*)bdDim.Scan0.ToPointer() : null;
                int dimStride = bdDim != null ? bdDim.Stride : 0;

                fixed (byte* pLutFixed = lut)
                fixed (byte* pDimFixed = dimLut)
                {
                    byte* pLut = pLutFixed;
                    byte* pDim = pDimFixed;
                    Parallel.For(0, height, y =>
                    {
                        ushort* sRow = (ushort*)(srcBase + (long)y * srcPitch);
                        byte* dRow = dstBase + (long)y * dstStride;
                        if (dimBase != null)
                        {
                            byte* mRow = dimBase + (long)y * dimStride;
                            for (int x = 0; x < width; x++)
                            {
                                int idx = x << 2;
                                ushort r = sRow[idx];
                                ushort g = sRow[idx + 1];
                                ushort b = sRow[idx + 2];
                                dRow[idx]     = pLut[b];
                                dRow[idx + 1] = pLut[g];
                                dRow[idx + 2] = pLut[r];
                                dRow[idx + 3] = 255;

                                mRow[idx]     = pDim[b];
                                mRow[idx + 1] = pDim[g];
                                mRow[idx + 2] = pDim[r];
                                mRow[idx + 3] = 255;
                            }
                        }
                        else
                        {
                            for (int x = 0; x < width; x++)
                            {
                                int idx = x << 2;
                                dRow[idx]     = pLut[sRow[idx + 2]];
                                dRow[idx + 1] = pLut[sRow[idx + 1]];
                                dRow[idx + 2] = pLut[sRow[idx]];
                                dRow[idx + 3] = 255;
                            }
                        }
                    });
                }
            }
            finally
            {
                bmp.UnlockBits(bd);
                if (dimmedBmp != null && bdDim != null) dimmedBmp.UnlockBits(bdDim);
            }
            return bmp;
        }

        private static unsafe Bitmap CopyBgra8Dual(
            IntPtr srcPtr, int srcPitch, int width, int height,
            bool buildDimmed, out Bitmap dimmedBmp)
        {
            var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            dimmedBmp = buildDimmed ? new Bitmap(width, height, PixelFormat.Format32bppArgb) : null;

            var bd = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            BitmapData bdDim = dimmedBmp != null
                ? dimmedBmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb)
                : null;

            try
            {
                byte* srcBase = (byte*)srcPtr.ToPointer();
                byte* dstBase = (byte*)bd.Scan0.ToPointer();
                int dstStride = bd.Stride;
                byte* dimBase = bdDim != null ? (byte*)bdDim.Scan0.ToPointer() : null;
                int dimStride = bdDim != null ? bdDim.Stride : 0;

                byte[] srgbDim = SrgbLinearDimLut;
                Parallel.For(0, height, y =>
                {
                    byte* sRow = srcBase + (long)y * srcPitch;
                    byte* dRow = dstBase + (long)y * dstStride;
                    byte* mRow = dimBase != null ? dimBase + (long)y * dimStride : null;
                    for (int x = 0; x < width; x++)
                    {
                        int idx = x << 2;
                        byte b = sRow[idx];
                        byte g = sRow[idx + 1];
                        byte r = sRow[idx + 2];
                        dRow[idx] = b; dRow[idx + 1] = g; dRow[idx + 2] = r; dRow[idx + 3] = 255;
                        if (mRow != null)
                        {
                            mRow[idx] = srgbDim[b];
                            mRow[idx + 1] = srgbDim[g];
                            mRow[idx + 2] = srgbDim[r];
                            mRow[idx + 3] = 255;
                        }
                    }
                });
            }
            finally
            {
                bmp.UnlockBits(bd);
                if (dimmedBmp != null && bdDim != null) dimmedBmp.UnlockBits(bdDim);
            }
            return bmp;
        }
    }

    // ==================== Borderless HDR-Accurate Fullscreen Selector ====================
    internal sealed class SelectionOverlayForm : Form
    {
        private readonly DesktopCaptureResult _cap;
        private Point _mousePos;
        private Point _startPt;
        private bool _dragging;
        private Rectangle _selRect;

        public bool Confirmed { get; private set; }
        public Rectangle SelectedRect { get { return _selRect; } }

        public SelectionOverlayForm(DesktopCaptureResult cap)
        {
            _cap = cap;
            _mousePos = new Point(
                Cursor.Position.X - cap.VirtualBounds.Left,
                Cursor.Position.Y - cap.VirtualBounds.Top);

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Bounds = cap.VirtualBounds;
            BackColor = Color.Black;
            TopMost = true;
            ShowInTaskbar = false;
            DoubleBuffered = true;
            Cursor = Cursors.Cross;
            KeyPreview = true;

            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.Opaque, true);
        }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            // No-op: prevent white/gray flash on initial frame
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Bounds = _cap.VirtualBounds;
            Activate();
            Focus();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape) { Confirmed = false; Close(); }
            else if (e.KeyCode == Keys.Enter && _selRect.Width >= 2 && _selRect.Height >= 2) { Confirmed = true; Close(); }
            base.OnKeyDown(e);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Right) { Confirmed = false; Close(); return; }
            if (e.Button == MouseButtons.Left)
            {
                _dragging = true;
                _startPt = e.Location;
                _selRect = new Rectangle(e.X, e.Y, 0, 0);
                Invalidate();
            }
            base.OnMouseDown(e);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            _mousePos = e.Location;
            if (_dragging)
            {
                int x = Math.Min(_startPt.X, e.X);
                int y = Math.Min(_startPt.Y, e.Y);
                int w = Math.Abs(e.X - _startPt.X);
                int h = Math.Abs(e.Y - _startPt.Y);
                _selRect = new Rectangle(x, y, w, h);
            }
            Invalidate();
            base.OnMouseMove(e);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left && _dragging)
            {
                _dragging = false;
                if (_selRect.Width >= 4 && _selRect.Height >= 4) { Confirmed = true; Close(); }
                else { _selRect = Rectangle.Empty; Invalidate(); }
            }
            base.OnMouseUp(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Bitmap bg = _cap.DimmedBitmap ?? _cap.Bitmap;
            g.DrawImageUnscaled(bg, 0, 0);

            if (_selRect.Width > 0 && _selRect.Height > 0)
            {
                g.DrawImage(_cap.Bitmap, _selRect, _selRect, GraphicsUnit.Pixel);
                using (var pen = new Pen(Color.FromArgb(255, 56, 189, 248), 2f))
                {
                    g.DrawRectangle(pen, _selRect);
                }

                string label = string.Format("{0} × {1}{2}", _selRect.Width, _selRect.Height,
                    _cap.UsedHdrToneMap ? " · HDR已校正" : "");
                DrawBadge(g, label, _selRect.Left, Math.Max(8, _selRect.Top - 30));
            }
            else
            {
                using (var pen = new Pen(Color.FromArgb(180, 56, 189, 248), 1f))
                {
                    g.DrawLine(pen, 0, _mousePos.Y, Width, _mousePos.Y);
                    g.DrawLine(pen, _mousePos.X, 0, _mousePos.X, Height);
                }
                string hint = _cap.UsedHdrToneMap
                    ? string.Format("明眸 OCR · HDR 色彩已校正 ({0:0} nits) · 拖动框选，右键/ESC 取消", _cap.MaxSdrWhiteNits)
                    : "明眸 OCR · 拖动框选区域，右键 / ESC 取消";
                int hx = Math.Min(Width - 420, Math.Max(12, _mousePos.X + 16));
                int hy = Math.Min(Height - 40, Math.Max(12, _mousePos.Y + 16));
                DrawBadge(g, hint, hx, hy);
            }
        }

        private static void DrawBadge(Graphics g, string text, int x, int y)
        {
            using (var font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point))
            {
                SizeF sz = g.MeasureString(text, font);
                var rect = new RectangleF(x, y, sz.Width + 14, sz.Height + 6);
                using (var bg = new SolidBrush(Color.FromArgb(215, 15, 23, 42)))
                using (var border = new Pen(Color.FromArgb(140, 56, 189, 248), 1f))
                using (var fg = new SolidBrush(Color.White))
                {
                    g.FillRectangle(bg, rect);
                    g.DrawRectangle(border, rect.X, rect.Y, rect.Width, rect.Height);
                    g.DrawString(text, font, fg, rect.X + 7, rect.Y + 3);
                }
            }
        }
    }
}
