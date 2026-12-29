// CC Remote tray app: starts and watches the cc-remote server, toggles Away, opens the page.
// Build: tray\build.cmd (uses the C# compiler that ships with Windows, no installs).
// CCRemote.exe NAME runs profiles\NAME; with no name it starts one icon per profile, or the plain server if there are none.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

class CcRemoteTray : ApplicationContext
{
    static string profile = "", Base = "http://127.0.0.1:8787";
    static string RunName { get { return "CCRemote" + profile; } }
    static string Title { get { return profile == "" ? "CC Remote" : "CC Remote (" + profile + ")"; } }
    static string ProfileDir(string name) { return Path.Combine(Root, "profiles", name); }
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    // the .exe can live anywhere (e.g. the Desktop): use the first folder that holds server.js
    static readonly string Root = FindRoot();
    static string FindRoot()
    {
        string exeDir = AppDomain.CurrentDomain.BaseDirectory;
        foreach (var d in new[] { Environment.GetEnvironmentVariable("CCR_ROOT"), Path.Combine(exeDir, ".."), exeDir, @"D:\cc-remote" })
            if (!string.IsNullOrEmpty(d) && File.Exists(Path.Combine(d, "server.js"))) return Path.GetFullPath(d);
        return @"D:\cc-remote";
    }
    static string LogFile { get { return Path.Combine(profile == "" ? Root : ProfileDir(profile), "server.log"); } }

    readonly NotifyIcon icon = new NotifyIcon();
    readonly ToolStripMenuItem status = new ToolStripMenuItem("Starting...") { Enabled = false };
    readonly ToolStripMenuItem startStop = new ToolStripMenuItem("Stop server");
    readonly ToolStripMenuItem away = new ToolStripMenuItem("Away (phone takes over)");
    readonly ToolStripMenuItem autostart = new ToolStripMenuItem("Start with Windows");
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 3000 };
    Process child;
    bool wantRunning = true, up, isAway;
    DateTime lastStart = DateTime.MinValue;
    IntPtr hIcon = IntPtr.Zero;

    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);

    CcRemoteTray()
    {
        var menu = new ContextMenuStrip();
        startStop.Click += (s, e) => { wantRunning = !wantRunning; if (wantRunning) StartServer(); else StopServer(); Tick(); };
        away.Click += (s, e) => { Post("/api/away", "{\"on\":" + (!isAway ? "true" : "false") + "}"); Tick(); };
        autostart.Checked = Registry.CurrentUser.OpenSubKey(RunKey).GetValue(RunName) != null;
        autostart.Click += (s, e) => ToggleAutostart();
        menu.Items.AddRange(new ToolStripItem[] {
            status, new ToolStripSeparator(), away,
            new ToolStripMenuItem("Open on this PC", null, (s, e) => Process.Start(Base)),
            startStop, new ToolStripMenuItem("Open log", null, (s, e) => { if (File.Exists(LogFile)) Process.Start("notepad.exe", LogFile); }),
            new ToolStripSeparator(), autostart,
            new ToolStripMenuItem("Exit", null, (s, e) => Quit()) });
        icon.ContextMenuStrip = menu;
        icon.DoubleClick += (s, e) => Process.Start(Base);
        icon.Visible = true;
        timer.Tick += (s, e) => Tick();
        timer.Start();
        if (!Alive()) StartServer();
        Tick();
        icon.ShowBalloonTip(4000, Title + " is on", "It lives by the clock (round icon). Right-click it to stop or exit.", ToolTipIcon.Info);
    }

    void StartServer()
    {
        if (child != null && !child.HasExited) return;
        lastStart = DateTime.Now;
        try
        {
            var psi = new ProcessStartInfo("node", profile == "" ? "server.js" : "server.js --profile " + profile)
            {
                WorkingDirectory = Root, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true
            };
            child = Process.Start(psi);
            child.OutputDataReceived += (s, e) => Log(e.Data);
            child.ErrorDataReceived += (s, e) => Log(e.Data);
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
        }
        catch (Exception ex) { Log("could not start node: " + ex.Message); icon.ShowBalloonTip(5000, Title, "Could not start node: " + ex.Message, ToolTipIcon.Error); }
    }

    void StopServer()
    {
        try { if (child != null && !child.HasExited) { child.Kill(); child.WaitForExit(3000); } } catch { }
        child = null;
    }

    void Tick()
    {
        string state = Get("/api/state");
        up = state != null;
        isAway = up && state.Contains("\"away\":true");
        // watchdog: server died while it should run -> restart, at most every 5s
        if (wantRunning && !up && (child == null || child.HasExited) && (DateTime.Now - lastStart).TotalSeconds > 5) StartServer();
        int sessions = up ? Regex.Matches(state, "\"sid\":").Count : 0;
        status.Text = !up ? (wantRunning ? "Server starting..." : "Server stopped")
            : string.Format("Server running · {0} sessions · Away {1}", sessions, isAway ? "ON" : "off");
        startStop.Text = wantRunning ? "Stop server" : "Start server";
        away.Checked = isAway;
        away.Enabled = up;
        icon.Text = Title + (!up ? ": stopped" : isAway ? ": Away ON" : ": running");
        SetIcon(!up ? Color.Gray : isAway ? Color.FromArgb(217, 119, 87) : Color.FromArgb(48, 209, 88));
    }

    void SetIcon(Color c)
    {
        using (var bmp = new Bitmap(32, 32))
        using (var g = Graphics.FromImage(bmp))
        using (var font = new Font("Segoe UI", 13, FontStyle.Bold, GraphicsUnit.Pixel))
        {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.FillEllipse(new SolidBrush(c), 1, 1, 30, 30);
            var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
            g.DrawString(profile == "" ? "CC" : profile.Substring(0, 1).ToUpper(), font, Brushes.Black, new RectangleF(0, 1, 32, 32), sf);
            var h = bmp.GetHicon();
            icon.Icon = Icon.FromHandle(h);
            if (hIcon != IntPtr.Zero) DestroyIcon(hIcon);
            hIcon = h;
        }
    }

    void ToggleAutostart()
    {
        using (var k = Registry.CurrentUser.OpenSubKey(RunKey, true))
        {
            if (autostart.Checked) k.DeleteValue(RunName, false);
            else k.SetValue(RunName, "\"" + Application.ExecutablePath + "\" " + profile);
        }
        autostart.Checked = !autostart.Checked;
    }

    void Quit()
    {
        timer.Stop();
        StopServer();
        icon.Visible = false;
        if (hIcon != IntPtr.Zero) DestroyIcon(hIcon);
        Application.Exit();
    }

    bool Alive() { return Get("/api/state") != null; }

    static string Get(string path)
    {
        try
        {
            var r = (HttpWebRequest)WebRequest.Create(Base + path);
            r.Timeout = 1500;
            using (var resp = r.GetResponse())
            using (var sr = new StreamReader(resp.GetResponseStream())) return sr.ReadToEnd();
        }
        catch { return null; }
    }

    static void Post(string path, string json)
    {
        try
        {
            var r = (HttpWebRequest)WebRequest.Create(Base + path);
            r.Method = "POST"; r.ContentType = "application/json"; r.Timeout = 3000;
            r.Headers.Add("x-ccr", "1");
            var b = Encoding.UTF8.GetBytes(json);
            using (var s = r.GetRequestStream()) s.Write(b, 0, b.Length);
            r.GetResponse().Close();
        }
        catch (Exception ex) { Log("away toggle failed: " + ex.Message); }
    }

    static readonly object logLock = new object();
    static void Log(string line)
    {
        if (line == null) return;
        lock (logLock) { try { File.AppendAllText(LogFile, DateTime.Now.ToString("s") + " " + line + Environment.NewLine); } catch { } }
    }

    [STAThread]
    static void Main(string[] args)
    {
        if (args.Length > 0 && args[0] != "")
        {
            string cfg = Path.Combine(ProfileDir(args[0]), "config.json");
            if (!Regex.IsMatch(args[0], @"^[\w-]+$") || !File.Exists(cfg)) { MessageBox.Show("No such profile: " + cfg, "CC Remote"); return; }
            profile = args[0];
            var port = Regex.Match(File.ReadAllText(cfg), "\"port\"\\s*:\\s*(\\d+)");
            if (port.Success) Base = "http://127.0.0.1:" + port.Groups[1].Value;
        }
        else if (Directory.Exists(Path.Combine(Root, "profiles")))
        {
            bool any = false;
            foreach (var d in Directory.GetDirectories(Path.Combine(Root, "profiles")))
                if (File.Exists(Path.Combine(d, "config.json"))) { any = true; Process.Start(Application.ExecutablePath, Path.GetFileName(d)); }
            if (any) return;
        }
        bool fresh;
        using (new Mutex(true, "CCRemoteTray" + profile, out fresh))
        {
            if (!fresh) { MessageBox.Show(Title + " is already running.\n\nLook for its round icon by the clock (click ^ if hidden).\nGreen = on, orange = Away on, grey = server stopped.\nRight-click it for Start/Stop and Exit.", "CC Remote"); return; }
            Application.EnableVisualStyles();
            Application.Run(new CcRemoteTray());
        }
    }
}
