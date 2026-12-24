using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ThriftyPiggy;

/// <summary>A window that shows one page of the gateway's own UI and nothing else.</summary>
class WebWindow : Form
{
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    /// <summary>Set by the tests, so they never put a window, icon or focus change in front of whoever is using the PC.</summary>
    public static readonly bool Unseen = Environment.GetEnvironmentVariable("THRIFTYPIGGY_UNSEEN") == "1";
    static readonly Point Nowhere = new(-20000, -20000);
    protected override bool ShowWithoutActivation => Unseen;
    protected override CreateParams CreateParams { get { var value = base.CreateParams; if (Unseen) value.ExStyle |= 0x08000000; /* never take focus */ return value; } }

    readonly WebView2 view = new() { Dock = DockStyle.Fill };
    string page;
    bool failed, spoken;
    DateTime loaded = DateTime.MaxValue;
    public event Action<WebWindow, JsonElement>? Message;

    protected WebWindow(string page)
    {
        this.page = page;
        Text = "ThriftyPiggy";
        Icon = Resources.Icon("app.ico");
        BackColor = Color.FromArgb(0xE9, 0xEB, 0xE4);
        view.DefaultBackgroundColor = BackColor;
        Controls.Add(view);
    }

    public async Task LoadPage(CoreWebView2Environment environment)
    {
        _ = Handle;
        await view.EnsureCoreWebView2Async(environment);
        var core = view.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.NavigationStarting += (_, e) =>
        {
            if (!e.Uri.StartsWith(Gateway.Origin + "/app/", StringComparison.Ordinal)) e.Cancel = true;
            else (spoken, loaded) = (false, DateTime.MaxValue);
        };
        core.NavigationCompleted += (_, e) => (failed, loaded) = (!e.IsSuccess, DateTime.UtcNow);
        core.WebMessageReceived += (_, e) =>
        {
            if (!e.Source.StartsWith(Gateway.Origin + "/app/", StringComparison.Ordinal)) return;
            spoken = true;
            using var document = JsonDocument.Parse(e.WebMessageAsJson);
            if (document.RootElement.ValueKind == JsonValueKind.Object) Message?.Invoke(this, document.RootElement.Clone());
        };
        core.Navigate(Gateway.Origin + page);
    }

    public void Go(string next)
    {
        page = next;
        view.CoreWebView2?.Navigate(Gateway.Origin + page);
    }

    /// <summary>
    /// Loads the page again if the gateway was down the first time. Our own page tells the app its theme as soon as it
    /// is there; one that stays silent came from another program that had the port.
    /// </summary>
    public void Recover()
    {
        if (!failed && (spoken || loaded > DateTime.UtcNow.AddSeconds(-4))) return;
        (failed, loaded) = (false, DateTime.MaxValue);
        if (view.CoreWebView2 is not { } core) return;
        // Going to the address that is already open would only jump within the page.
        if (core.Source == Gateway.Origin + page) core.Reload(); else core.Navigate(Gateway.Origin + page);
    }

    public void Send(object message) => view.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(message));

#if DEBUG
    public Task<string> Run(string script) => view.CoreWebView2.ExecuteScriptAsync(script);

    public Task Picture(Stream target) => view.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, target);
#endif

    public void SetDark(bool dark)
    {
        var on = dark ? 1 : 0;
        _ = DwmSetWindowAttribute(Handle, 20, ref on, sizeof(int));
        BackColor = dark ? Color.FromArgb(0x0C, 0x12, 0x0F) : Color.FromArgb(0xE9, 0xEB, 0xE4);
        view.DefaultBackgroundColor = BackColor;
    }

    protected void Present()
    {
        if (Unseen) { StartPosition = FormStartPosition.Manual; ShowInTaskbar = false; Location = Nowhere; }
        Show();
        if (!Unseen) Activate();
    }

    protected void RoundCorners() { var round = 2; _ = DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int)); }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        // Closing puts the window away; the tray icon stays.
        if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); }
        base.OnFormClosing(e);
    }
}

sealed class MainWindow : WebWindow
{
    public MainWindow() : base("/app/#/overview")
    {
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        MinimumSize = new Size(LogicalToDeviceUnits(520), LogicalToDeviceUnits(560));
        var area = Screen.PrimaryScreen!.WorkingArea;
        Size = new Size(Math.Min(LogicalToDeviceUnits(1280), area.Width - 40), Math.Min(LogicalToDeviceUnits(900), area.Height - 40));
    }

    public void Open(string? target)
    {
        if (target is "overview" or "activity" or "apps" or "providers" or "documents" or "settings") Go($"/app/#/{target}");
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Present();
    }
}

sealed class TrayPanel : WebWindow
{
    DateTime hiddenAt = DateTime.MinValue;

    public TrayPanel() : base("/app/#tray")
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
    }

    protected override CreateParams CreateParams
    {
        get { var value = base.CreateParams; value.ExStyle |= 0x80; /* keep out of Alt+Tab */ value.ClassStyle |= 0x20000; /* shadow */ return value; }
    }

    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); RoundCorners(); }

    protected override void OnDeactivate(EventArgs e) { base.OnDeactivate(e); Dismiss(); }

    public void Dismiss() { if (Visible) { hiddenAt = DateTime.UtcNow; Hide(); } }

    public void Toggle()
    {
        // Clicking the icon while the panel is open already hid it by taking focus.
        if (Visible || DateTime.UtcNow - hiddenAt < TimeSpan.FromMilliseconds(250)) { Dismiss(); return; }
        var cursor = Cursor.Position;
        var area = Screen.FromPoint(cursor).WorkingArea;
        var gap = LogicalToDeviceUnits(12);
        Size = new Size(LogicalToDeviceUnits(372), Math.Min(LogicalToDeviceUnits(624), area.Height - 2 * gap));
        Location = new Point(
            Math.Clamp(cursor.X - Width / 2, area.Left + gap, area.Right - Width - gap),
            cursor.Y < area.Top + area.Height / 2 ? area.Top + gap : area.Bottom - Height - gap);
        Present();
    }
}

static class Resources
{
    public static Icon Icon(string name, Size? size = null)
    {
        using var stream = typeof(Resources).Assembly.GetManifestResourceStream(name)!;
        return size is { } wanted ? new Icon(stream, wanted) : new Icon(stream);
    }
}
