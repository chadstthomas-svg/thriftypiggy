using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace ThriftyPiggy;

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        var name = $"ThriftyPiggyApp-{Gateway.Port}";
        using var signal = new EventWaitHandle(false, EventResetMode.AutoReset, name, out var first);
        if (!first) { if (!args.Contains("--tray")) signal.Set(); return; } // already running: ask it to open its window

        ApplicationConfiguration.Initialize();
        if (Gateway.FindRoot() is not { } root)
        {
            MessageBox.Show("ThriftyPiggy could not find its gateway files. Keep ThriftyPiggy.exe inside the project folder.", "ThriftyPiggy", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        var gateway = new Gateway(root);
        if (args.Contains("--signin") && File.Exists(TrayApp.StayClosed(gateway))) return;
        SystemEvents.SessionEnding += (_, e) => gateway.Log($"Windows is closing the app ({e.Reason}).");
        Application.Run(new TrayApp(gateway, signal, args));
        gateway.Log("The app has ended.");
    }
}

sealed class TrayApp : ApplicationContext
{
    // The tests switch this on and off. Theirs is a key Windows never reads, so what really starts at sign-in stays the owner's choice.
    static readonly string RunKey = WebWindow.Unseen ? @"Software\ThriftyPiggy\Test" : @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunName = "ThriftyPiggy";
    readonly Gateway gateway;
    readonly NotifyIcon tray;
    readonly MainWindow window = new();
    readonly TrayPanel panel = new();
    readonly System.Windows.Forms.Timer timer = new() { Interval = 5000 };
    readonly Icon on = Resources.Icon("tray.ico", SystemInformation.SmallIconSize);
    readonly Icon off = Resources.Icon("tray-off.ico", SystemInformation.SmallIconSize);
    bool checking, again, pinned, wasUp = true;
    string? balloonView;
    readonly Updater updater;

    public TrayApp(Gateway gateway, EventWaitHandle signal, string[] args)
    {
        this.gateway = gateway;
        updater = new Updater(gateway);
        var menu = new ContextMenuStrip();
        menu.Items.Add("Open dashboard", null, (_, _) => window.Open(null)).Font = new Font(menu.Font, FontStyle.Bold);
        menu.Items.Add("Providers", null, (_, _) => window.Open("providers"));
        menu.Items.Add("Settings", null, (_, _) => window.Open("settings"));
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Restart gateway", null, async (_, _) => await Restart());
        menu.Items.Add("Open logs folder", null, (_, _) => OpenFolder());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Quit (gateway keeps running)", null, (_, _) => Quit("the tray menu"));
        tray = new NotifyIcon { Icon = on, Text = "ThriftyPiggy", ContextMenuStrip = menu, Visible = !WebWindow.Unseen };
        tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) panel.Toggle(); };
        tray.MouseDoubleClick += (_, e) => { if (e.Button == MouseButtons.Left) { panel.Dismiss(); window.Open(null); } };

        tray.BalloonTipClicked += (_, _) => { panel.Dismiss(); window.Open(balloonView); };

        window.Message += Handle;
        panel.Message += Handle;
        timer.Tick += async (_, _) => await Check();
        _ = window.Handle;
        gateway.Stopped += () => { try { window.BeginInvoke(async () => await Check()); } catch (InvalidOperationException) { /* the app is closing */ } };
        ThreadPool.RegisterWaitForSingleObject(signal, (_, _) => window.BeginInvoke(() => window.Open(null)), null, -1, false);
        _ = Begin(args);
    }

    async Task Begin(string[] args)
    {
        try
        {
            if (args.Contains("--replace")) await gateway.Restart(); else await gateway.Ensure();
            timer.Start(); // watching and notices do not wait for the windows, which can take a while on a busy PC
            TellUpdateResult();
            var environment = await Browser();
            await panel.LoadPage(environment);
            await window.LoadPage(environment);
            if (!args.Contains("--tray")) window.Open(null);
#if DEBUG
            if (Environment.GetEnvironmentVariable("THRIFTYPIGGY_TEST_PORT") is { } port) _ = TestHook.Serve(port, window, panel);
#endif
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show("Without Microsoft's WebView2, ThriftyPiggy cannot show its window. The gateway itself is running.\n\nQuit and open ThriftyPiggy again to try once more, or get WebView2 from microsoft.com.", "ThriftyPiggy", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "ThriftyPiggy", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        timer.Start();
        await Check();
    }

    /// <summary>The part of Windows that draws the window. Windows 11 has it; on Windows 10 it can be missing and is then fetched from Microsoft.</summary>
    async Task<CoreWebView2Environment> Browser()
    {
        var folder = Path.Combine(gateway.Data, "webview");
        try { return await CoreWebView2Environment.CreateAsync(null, folder); }
        catch (WebView2RuntimeNotFoundException)
        {
            if (MessageBox.Show("ThriftyPiggy shows its window with Microsoft's WebView2, which is not on this PC.\n\nDownload it from Microsoft and install it now?", "ThriftyPiggy", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) throw;
            var file = Path.Combine(Path.GetTempPath(), $"MicrosoftEdgeWebview2Setup-{Guid.NewGuid():N}.exe");
            try
            {
                using var http = new HttpClient();
                await File.WriteAllBytesAsync(file, await http.GetByteArrayAsync("https://go.microsoft.com/fwlink/p/?LinkId=2124703")); // Microsoft's own lasting address for it
                using var setup = Process.Start(new ProcessStartInfo(file, "/silent /install") { UseShellExecute = false }) ?? throw new WebView2RuntimeNotFoundException();
                await setup.WaitForExitAsync();
                gateway.Log($"WebView2 setup ended with code {setup.ExitCode}");
            }
            catch (HttpRequestException error) { gateway.Log($"WebView2 could not be downloaded: {error.Message}"); }
            finally { try { File.Delete(file); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* Windows clears its temp folder */ } }
            return await CoreWebView2Environment.CreateAsync(null, folder);
        }
    }

    async Task Check()
    {
        if (checking) { again = true; return; }
        checking = true;
        try
        {
            var state = await gateway.Ensure();
            var up = state != GatewayState.Down;
            pinned = pinned || PinIcon();
            tray.Icon = up ? on : off;
            tray.Text = state switch { GatewayState.Up => "ThriftyPiggy: gateway running", GatewayState.Busy => "ThriftyPiggy: gateway busy", _ => "ThriftyPiggy: gateway stopped" };
            if (state == GatewayState.Up) { window.Recover(); panel.Recover(); await Announce(); }
            if (up && DateTime.UtcNow - updater.Checked > TimeSpan.FromDays(1)) _ = LookForUpdate();
            if (!up && wasUp) Say("Gateway stopped", gateway.Problem ?? "Connected apps cannot reach your providers until it restarts.");
            wasUp = up;
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { gateway.Log($"Could not start the gateway: {error.Message}"); tray.Icon = off; tray.Text = "ThriftyPiggy: gateway stopped"; if (wasUp) Say("Gateway stopped", error.Message); wasUp = false; }
        finally { checking = false; }
        TellUpdateResult(); // setup writes it a moment after this app has started
        if (again) { again = false; await Check(); }
    }

    void Say(string title, string text, ToolTipIcon icon = ToolTipIcon.Warning, string? view = null)
    {
        balloonView = view;
        tray.ShowBalloonTip(8000, title, text, icon);
    }

    /// <summary>Shows what the gateway wants the user to know, once each. The gateway remembers what was shown.</summary>
    async Task Announce()
    {
        if (await gateway.Get("/api/notices") is not { } answer || !answer.TryGetProperty("notices", out var list)) return;
        foreach (var notice in list.EnumerateArray().Where(notice => !notice.GetProperty("shown").GetBoolean()))
        {
            if (!await gateway.Post("/api/notices/shown", new { ids = new[] { notice.GetProperty("id").GetString() } })) return;
            Say(notice.GetProperty("title").GetString()!, notice.GetProperty("text").GetString()!, notice.GetProperty("kind").GetString() is "added" or "question" or "plan" ? ToolTipIcon.Info : ToolTipIcon.Warning, notice.GetProperty("view").GetString());
            return; // the next one follows at the next check
        }
    }

    /// <summary>Once a day. A new version is announced once and then waits under Settings.</summary>
    async Task LookForUpdate()
    {
        await updater.Check();
        SendState(window);
        var told = Path.Combine(gateway.Data, "update-told");
        if (updater.Status != "available" || (File.Exists(told) && File.ReadAllText(told) == updater.Version)) return;
        File.WriteAllText(told, updater.Version);
        Say($"ThriftyPiggy {updater.Version} is ready", "Install it under Settings. ZCode can stay open.", ToolTipIcon.Info, "settings");
    }

    async Task InstallUpdate()
    {
        var work = updater.Install();
        SendState(window);
        await work;
        SendState(window);
    }

    /// <summary>Setup leaves a line about how it went, since it closed the window that started it.</summary>
    void TellUpdateResult()
    {
        var path = Path.Combine(gateway.Data, "update-result.json");
        try
        {
            if (!File.Exists(path)) return;
            var text = File.ReadAllText(path);
            File.Delete(path);
            using var result = JsonDocument.Parse(text);
            var ok = result.RootElement.GetProperty("ok").GetBoolean();
            Say(ok ? "ThriftyPiggy was updated" : "The update did not work", result.RootElement.GetProperty("message").GetString()!, ok ? ToolTipIcon.Info : ToolTipIcon.Warning, "settings");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* setup is still writing it; the next check shows it */ }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException) { gateway.Log($"Update result: {error.Message}"); }
    }

    async Task Restart()
    {
        if (await gateway.Restart() is { } problem) Say("Could not restart", problem);
        await Check();
    }

    async void Handle(WebWindow source, JsonElement message)
    {
        switch (message.TryGetProperty("type", out var type) ? type.GetString() : null)
        {
            case "hello": SendState(source); break;
            case "theme": source.SetDark(Flag(message, "dark")); break;
            case "open": panel.Dismiss(); window.Open(message.TryGetProperty("view", out var view) ? view.GetString() : null); break;
            case "hide": panel.Dismiss(); break;
            case "restart": await Restart(); break;
            case "folder": OpenFolder(); break;
            case "chats": source.Send(new { type = "chats", token = gateway.ViewToken() }); break;
            case "autostart": SetAutostart(Flag(message, "on")); SendState(source); break;
            case "update-check": { var work = updater.Check(); SendState(source); await work; SendState(source); break; }
            case "update-install": await InstallUpdate(); break;
            case "quit": Quit(source == panel ? "the tray panel" : "the window"); break;
        }
    }

    static bool Flag(JsonElement message, string name) => message.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;

    // Earlier versions made a sign-in shortcut. It is left alone, and this file tells it to do nothing.
    public static string StayClosed(Gateway gateway) => Path.Combine(gateway.Data, "stay-closed-at-sign-in");
    static readonly string OldShortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), "ScaleDown ZCode Gateway.lnk");

    void SendState(WebWindow target)
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey);
        var starts = (key?.GetValue(RunName) is not null || File.Exists(OldShortcut)) && !File.Exists(StayClosed(gateway));
        target.Send(new { type = "state", autostart = starts, version = Application.ProductVersion, update = new { status = updater.Status, version = updater.Version, problem = updater.Problem } });
    }

    void SetAutostart(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey);
        if (enabled)
        {
            key.SetValue(RunName, $"\"{Environment.ProcessPath}\" --tray --signin");
            File.Delete(StayClosed(gateway));
        }
        else
        {
            key.DeleteValue(RunName, false);
            File.WriteAllText(StayClosed(gateway), "");
        }
    }

    /// <summary>Windows 11 tucks new tray icons behind the arrow. Show ours beside the clock once; after that the choice is the user's.</summary>
    static bool PinIcon()
    {
        using var icons = Registry.CurrentUser.OpenSubKey(@"Control Panel\NotifyIconSettings");
        foreach (var name in icons?.GetSubKeyNames() ?? [])
        {
            using var icon = icons!.OpenSubKey(name, true);
            // Windows may store the path with a folder id in front, so compare the end of it.
            if (icon?.GetValue("ExecutablePath") is not string path || !Environment.ProcessPath!.EndsWith(path[(path.IndexOf('}') + 1)..], StringComparison.OrdinalIgnoreCase)) continue;
            if (icon.GetValue("IsPromoted") is null) icon.SetValue("IsPromoted", 1, RegistryValueKind.DWord);
            return true;
        }
        return false;
    }

    void OpenFolder() => Process.Start(new ProcessStartInfo("explorer.exe", $"\"{gateway.Data}\"") { UseShellExecute = false })?.Dispose();

    void Quit(string from)
    {
        gateway.Log($"Closed from {from}. The gateway keeps running.");
        timer.Stop();
        tray.Visible = false;
        tray.Dispose();
        ExitThread();
    }
}
