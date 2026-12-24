using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace ThriftyPiggy.Setup;

/// <summary>
/// Installs ThriftyPiggy for the current user, without administrator rights. --quiet asks nothing, --uninstall removes it again.
/// The same program without the app inside is kept in the install folder as Uninstall.exe.
/// </summary>
static class Program
{
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\ThriftyPiggy";
    public const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    public static readonly string Programs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs");
    public static readonly bool Scratch = Environment.GetEnvironmentVariable("THRIFTYPIGGY_INSTALL_DIR") is not null; // setup/check.mjs: no registry, no shortcuts
    // The full path, because Windows may hand out a shortened one such as C:\Users\LONGNA~1, and files are compared with it.
    static readonly string Target = Path.GetFullPath(Environment.GetEnvironmentVariable("THRIFTYPIGGY_INSTALL_DIR") ?? Path.Combine(Programs, "ThriftyPiggy"));
    static readonly string Exe = Path.Combine(Target, "app", "ThriftyPiggy.exe");
    static readonly string Node = Path.Combine(Target, "node", "node.exe");
    static readonly string StartMenu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "ThriftyPiggy.lnk");
    static readonly string Remover = Path.Combine(Target, "Uninstall.exe");
    static readonly string Previous = Path.Combine(Target, "previous");
    static readonly string Version = Application.ProductVersion;
    static readonly string Chip = Assembly.GetExecutingAssembly().GetCustomAttributes<AssemblyMetadataAttribute>().First(item => item.Key == "Chip").Value ?? "";
    static readonly bool Slim = Assembly.GetExecutingAssembly().GetManifestResourceInfo("payload.zip") is null;
    static string EnvFile => Path.Combine(Target, ".env");
    static string Origin => $"http://127.0.0.1:{Port}";
    static bool quiet, moving;

    [STAThread]
    static int Main(string[] args)
    {
        quiet = args.Contains("--quiet");
        if (Array.IndexOf(args, "--tidy") is >= 0 and var at) { Move.Tidy(int.Parse(args[at + 1]), Target); return 0; }
        var uninstall = Slim || args.Contains("--uninstall");
        Action work = uninstall ? Uninstall : Install;
        if (quiet)
        {
            try { work(); return 0; }
            catch (Exception error) { Console.Error.WriteLine(error.Message); Note(false, error.Message); return 2; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using var window = uninstall
            ? new SetupWindow(true, "Remove ThriftyPiggy?", "Every connected app gets its own settings back first.", work,
                $"Your AI apps talk to their providers directly again. Restart them to use that.\n\nYour key, settings and usage history are still in {Target}. Delete that folder if you do not need them.")
            : new SetupWindow(false, "Install ThriftyPiggy?", (Move.Possible && !Installed
                ? $"It takes the place of the ScaleDown app and moves your key, settings, history and saved chats to {Target}.\n\nAI apps that are connected stay connected."
                : $"It goes in {Target} and into the Start menu. An existing key, settings and history are kept.\n\nNo AI app is changed before you connect it."), work, null);
        Application.Run(window);
        return window.Code;
    }

    static bool Installed => File.Exists(Path.Combine(Target, "server.mjs")) || File.Exists(Path.Combine(Target, "routes.json"));

    static void Install()
    {
        CheckPc();
        var fresh = !Installed;
        moving = fresh && Move.Possible;
        var before = Running();
        StopApp(); // only the window; the gateway keeps answering the AI apps until the new one takes over
        if (moving) Move.StopOldApp();
        Directory.CreateDirectory(Target);
        try
        {
            SetAside();
            Unpack();
            if (moving) Move.CopyState(Target); else if (fresh) ChoosePort();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            PutBack(null);
            throw new InvalidOperationException($"The files could not be replaced, so nothing was changed. {error.Message}");
        }
        if (!Scratch) { Shortcut(StartMenu, Exe); Register(); }
        else if (Environment.GetEnvironmentVariable("GATEWAY_PORT") is null) return;

        Start((before is null ? "" : "--replace ") + (quiet ? "--tray" : ""));
        // The first start is slow while Windows' virus scanner looks at the new files, or when the PC is busy.
        for (var deadline = DateTime.UtcNow.AddSeconds(Patience); DateTime.UtcNow < deadline; Thread.Sleep(300))
            if (Health() is { } now && now.Pid != before && now.Version == Version)
            {
                Clear(Previous);
                if (moving)
                {
                    if (!Scratch) Move.TellWindows(Exe);
                    Process.Start(new ProcessStartInfo(Remover, $"--tidy {before ?? 0}") { UseShellExecute = false, WorkingDirectory = Target })?.Dispose();
                }
                Note(true, moving ? "ScaleDown is now called ThriftyPiggy. Your key, settings, history and saved chats came along." : $"ThriftyPiggy {Version} is installed.");
                return;
            }
        var restored = PutBack(before);
        throw new InvalidOperationException(restored ? "The new version did not start, so the previous one was put back." : "ThriftyPiggy did not start. The logs are in its data folder.");
    }

#if BROKEN
    const int Patience = 20; // the test version that cannot start
#else
    const int Patience = 120;
#endif

    static void CheckPc()
    {
        if (Environment.OSVersion.Version.Build < 19041) throw new InvalidOperationException("ThriftyPiggy needs Windows 11, or Windows 10 version 2004 or later.");
        // Asked this way because a program that Windows translates for another chip is told it runs on that one.
        if (Chip == "arm64" && IsWow64Process2(Process.GetCurrentProcess().Handle, out _, out var chip) && chip != 0xAA64)
            throw new InvalidOperationException("This setup is for PCs with an ARM chip. Yours needs ThriftyPiggy-Setup-x64.exe.");
    }

    [DllImport("kernel32.dll")]
    static extern bool IsWow64Process2(IntPtr process, out ushort emulated, out ushort native);

    static string Port => Environment.GetEnvironmentVariable("GATEWAY_PORT") ?? WrittenPort(Target) ?? (moving ? WrittenPort(Move.Folder) : null) ?? "8788";

    static string? WrittenPort(string folder)
    {
        try { return File.ReadLines(Path.Combine(folder, ".env")).FirstOrDefault(line => line.StartsWith("GATEWAY_PORT="))?.Substring(13).Trim(); }
        catch (IOException) { return null; }
    }

    static HashSet<int> TakenPorts() => new(IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Select(end => end.Port));

    /// <summary>A new install takes a free port and writes it down. 8788, which the first versions used, is also what DietCode's instructions say.</summary>
    static void ChoosePort()
    {
        if (WrittenPort(Target) is not null) return;
        var taken = TakenPorts();
        var port = Enumerable.Range(47800, 100).First(candidate => !taken.Contains(candidate));
        var text = File.Exists(EnvFile) ? File.ReadAllText(EnvFile) : "";
        File.WriteAllText(EnvFile, $"{text}{(text.Length == 0 || text.EndsWith("\n") ? "" : "\n")}GATEWAY_PORT={port}\n");
    }

    static void Register()
    {
        using var key = Registry.CurrentUser.CreateSubKey(UninstallKey);
        key.SetValue("DisplayName", "ThriftyPiggy");
        key.SetValue("DisplayVersion", Version);
        key.SetValue("Publisher", "ThriftyPiggy");
        key.SetValue("DisplayIcon", Exe);
        key.SetValue("InstallLocation", Target);
        key.SetValue("UninstallString", $"\"{Remover}\" --uninstall");
        key.SetValue("QuietUninstallString", $"\"{Remover}\" --uninstall --quiet");
        key.SetValue("EstimatedSize", (int)(new DirectoryInfo(Target).GetFiles("*", SearchOption.AllDirectories).Sum(file => file.Length) / 1024), RegistryValueKind.DWord);
        key.SetValue("NoModify", 1);
        key.SetValue("NoRepair", 1);
    }

    // What setup owns in the install folder. The key, routes and data folder are never in it, and neither are node and
    // Uninstall.exe, which can be in use.
    static readonly string[] Folders = ["app", "ui", "connections"];
    static IEnumerable<string> ProgramFiles(string root) => !Directory.Exists(root) ? [] :
        Directory.GetFiles(root, "*.mjs").Concat(new[] { "package.json", "LICENSE", "COMMERCIAL.md", "THIRD-PARTY.txt" }.Select(name => Path.Combine(root, name)).Where(File.Exists));

    public static void ClearProgram(string root)
    {
        foreach (var file in ProgramFiles(root).ToList()) Patiently(() => File.Delete(file));
        foreach (var name in Folders) Clear(Path.Combine(root, name));
    }

    public static void Clear(string folder)
    {
        try { Patiently(() => { if (Directory.Exists(folder)) Directory.Delete(folder, true); }); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* leftovers in there are harmless */ }
    }

    /// <summary>The closed app's browser processes and the virus scanner can hold on to a file for a moment.</summary>
    static void Patiently(Action action)
    {
        for (var attempt = 0; ; attempt++)
            try { action(); return; }
            catch (Exception error) when (attempt < 24 && error is IOException or UnauthorizedAccessException) { Stop("DocumentReader", Target); Thread.Sleep(250); }
    }

    static void MoveProgram(string from, string to)
    {
        Directory.CreateDirectory(to);
        foreach (var file in ProgramFiles(from).ToList()) Patiently(() => File.Move(file, Path.Combine(to, Path.GetFileName(file))));
        foreach (var name in Folders)
            if (Directory.Exists(Path.Combine(from, name))) Patiently(() => Directory.Move(Path.Combine(from, name), Path.Combine(to, name)));
    }

    static void SetAside()
    {
        Clear(Previous);
        if (File.Exists(Path.Combine(Target, "server.mjs"))) MoveProgram(Target, Previous); else ClearProgram(Target);
    }

    static void Unpack()
    {
        using var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip")!;
        using var zip = new ZipArchive(payload);
        // The running gateway and the AI apps' document tool use node.exe, so it is only replaced when it is another one.
        string? text(string name) { using var reader = new StreamReader(zip.GetEntry(name)!.Open()); return reader.ReadToEnd().Trim(); }
        var sameNode = File.Exists(Node) && File.Exists(Node + ".txt") && File.ReadAllText(Node + ".txt").Trim() == text("node/node.exe.txt");
        foreach (var entry in zip.Entries)
        {
            var path = Path.GetFullPath(Path.Combine(Target, entry.FullName));
            if (!path.StartsWith(Target + @"\", StringComparison.OrdinalIgnoreCase) || entry.Name == "" || (sameNode && entry.FullName.StartsWith("node/"))) continue;
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            if (path.EndsWith(".exe") && File.Exists(path)) MakeRoom(path);
            entry.ExtractToFile(path, true);
        }
    }

    /// <summary>Windows does not let a running program be replaced or deleted, but it can be renamed.</summary>
    static void MakeRoom(string path)
    {
        foreach (var old in Directory.GetFiles(Path.GetDirectoryName(path)!, Path.GetFileName(path) + ".old-*"))
            try { File.Delete(old); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* still running; next time */ }
        try { File.Delete(path); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { File.Move(path, $"{path}.old-{DateTime.UtcNow.Ticks}"); }
    }

    static bool PutBack(int? before)
    {
        StopApp();
        if (before is not null && Health() is { } broken && broken.Pid != before) StopGateway();
        if (File.Exists(Path.Combine(Previous, "server.mjs")))
        {
            ClearProgram(Target);
            MoveProgram(Previous, Target);
            Clear(Previous);
            if (!Scratch) Register();
            Start("--tray");
            return true;
        }
        if (!moving) return false;
        // The old copy has not been touched. Without the new one's files, the next try starts from the beginning again.
        Unregister();
        Clear(Target);
        Move.StartOldApp();
        return true;
    }

    /// <summary>Leaves the outcome for the app, which shows it after a quiet update.</summary>
    static void Note(bool ok, string message)
    {
        if (!quiet || !Directory.Exists(Target)) return;
        try
        {
            Directory.CreateDirectory(Path.Combine(Target, "data"));
            var path = Path.Combine(Target, "data", "update-result.json");
            File.WriteAllText(path + ".tmp", new JavaScriptSerializer().Serialize(new { ok, message }));
            File.Delete(path);
            File.Move(path + ".tmp", path); // in one step, so the app never reads half of it
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* only a notice */ }
    }

    static void Uninstall()
    {
        // Without this, connected apps would keep calling a gateway that no longer exists.
        if (File.Exists(Path.Combine(Target, "configure-zcode.mjs")))
        {
            if (!File.Exists(Node)) throw new InvalidOperationException("Part of ThriftyPiggy is missing, so your AI apps could not get their settings back. Install it again, then remove it.");
            using var restore = Process.Start(new ProcessStartInfo(Node, "configure-zcode.mjs --restore") { WorkingDirectory = Target, UseShellExecute = false, CreateNoWindow = true })!;
            if (!restore.WaitForExit(30000) || restore.ExitCode != 0) throw new InvalidOperationException("Not every connected app could be put back, so nothing was removed. Close your AI apps and try again.");
        }
        StopApp();
        StopGateway();
        if (!Scratch) Unregister();
        // The key, routes and data folder stay.
        ClearProgram(Target);
        Clear(Previous);
        // The gateway gets a moment to finish its replies. Document tools that AI apps started end here too.
        for (var deadline = DateTime.UtcNow.AddSeconds(10); DateTime.UtcNow < deadline && Running("node", Target).Any(); Thread.Sleep(250)) { }
        Stop("node", Target);
        Clear(Path.Combine(Target, "node"));
    }

    static void Unregister()
    {
        if (Scratch) return;
        using (var run = Registry.CurrentUser.OpenSubKey(RunKey, true)) if (run?.GetValue("ThriftyPiggy") is string value && value.IndexOf(Target, StringComparison.OrdinalIgnoreCase) >= 0) run.DeleteValue("ThriftyPiggy");
        File.Delete(StartMenu);
        Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false);
    }

    // Through the shell, so the app does not hold on to anything of setup's.
    static void Start(string arguments) => Process.Start(new ProcessStartInfo(Exe, arguments) { WorkingDirectory = Path.GetDirectoryName(Exe)!, UseShellExecute = true })?.Dispose();

    /// <summary>The processes with this name that run from this folder. Another program could have one with the same name.</summary>
    static IEnumerable<int> Running(string name, string folder)
    {
        foreach (var process in Process.GetProcessesByName(name))
            using (process)
            {
                string? path;
                try { path = process.MainModule?.FileName; }
                catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { continue; } // gone already, or someone else's
                if (path?.StartsWith(folder + @"\", StringComparison.OrdinalIgnoreCase) == true) yield return process.Id;
            }
    }

    public static void Stop(string name, string folder)
    {
        foreach (var id in Running(name, folder).ToList())
            try
            {
                using var process = Process.GetProcessById(id);
                process.Kill();
                process.WaitForExit(5000);
            }
            catch (Exception error) when (error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { /* already gone */ }
    }

    static void StopApp()
    {
        Stop("DocumentReader", Target);
        Stop("ThriftyPiggy", Target);
    }

    static string? Ask(string method, string path)
    {
        try
        {
            var request = WebRequest.CreateHttp(Origin + path);
            (request.Proxy, request.KeepAlive, request.Timeout, request.Method) = (null, false, 3000, method);
            request.Headers["x-scaledown-app"] = "1"; // the first versions know it by this name
            if (method == "POST") { request.ContentLength = 2; using var body = request.GetRequestStream(); body.Write(Encoding.ASCII.GetBytes("{}"), 0, 2); }
            using var response = request.GetResponse();
            using var reader = new StreamReader(response.GetResponseStream()!);
            return reader.ReadToEnd();
        }
        catch (Exception error) when (error is WebException or IOException) { return null; }
    }

    static (int Pid, string Version)? Health()
    {
        try
        {
            if (Ask("GET", "/healthz") is not { } text || new JavaScriptSerializer().DeserializeObject(text) is not Dictionary<string, object> health) return null;
            if (!health.ContainsKey("scaledownKeyConfigured") || !health.TryGetValue("pid", out var pid)) return null;
            return ((int)pid, health.TryGetValue("version", out var version) ? version as string ?? "" : "");
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or InvalidCastException) { return null; }
    }

    /// <summary>
    /// The process id of the gateway that is running now. On a busy PC it may take a while to answer, and setup must
    /// not mistake it for the new one later, so it gets some time, and then the note it left when it started counts.
    /// </summary>
    static int? Running()
    {
        var port = int.Parse(Port);
        for (var deadline = DateTime.UtcNow.AddSeconds(12); ; Thread.Sleep(300))
        {
            if (Health() is { } gateway) return gateway.Pid;
            if (!TakenPorts().Contains(port)) return null;
            if (DateTime.UtcNow > deadline) break;
        }
        try { return int.TryParse(File.ReadAllText(Path.Combine(moving ? Move.Folder : Target, "data", "gateway.pid")), out var pid) ? pid : null; }
        catch (IOException) { return null; }
    }

    /// <summary>Asks the gateway to finish its replies and leave; ends it only if it is too old to understand.</summary>
    static void StopGateway()
    {
        if (Health() is not { } gateway || Ask("POST", "/api/handover") is not null) return;
        try
        {
            using var process = Process.GetProcessById(gateway.Pid);
            if (process.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase)) { process.Kill(); process.WaitForExit(5000); }
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException) { /* already gone */ }
    }

    /// <summary>Makes a shortcut to the app, or changes one that points at the program named in "only".</summary>
    public static void Shortcut(string path, string exe, string? only = null)
    {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell")!)!;
        dynamic link = shell.CreateShortcut(path);
        if (only is not null && !only.Equals((string)link.TargetPath, StringComparison.OrdinalIgnoreCase)) return;
        link.TargetPath = exe;
        link.WorkingDirectory = Path.GetDirectoryName(exe);
        link.IconLocation = exe + ",0";
        link.Description = "Shrinks long AI chats and reads documents for your AI apps";
        link.Save();
    }
}
