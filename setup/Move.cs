using System.Diagnostics;
using Microsoft.Win32;

namespace ThriftyPiggy.Setup;

/// <summary>
/// Brings over an install from before version 2, when the app was called ScaleDown: its key, addresses, settings, history
/// and saved chats. The old copy stays as it is until the new one runs, and its gateway may finish the replies it is working on.
/// </summary>
static class Move
{
    static readonly string Old = Program.Scratch ? Environment.GetEnvironmentVariable("THRIFTYPIGGY_OLD_DIR") is { Length: > 0 } old ? Path.GetFullPath(old) : "" : Path.Combine(Program.Programs, "ScaleDown");
    static readonly string OldExe = Path.Combine(Old, "app", "ScaleDown.exe");
    static readonly string[] State = [".env", "routes.json"];

    /// <summary>Another company's program could have a folder with that name too, so this looks for the gateway's own files.</summary>
    public static bool Possible => Old != "" && new[] { "server.mjs", "configure-zcode.mjs", "package.json" }.All(name => File.Exists(Path.Combine(Old, name)));
    public static string Folder => Old;

    public static void StopOldApp() => Program.Stop("ScaleDown", Old);
    public static void StartOldApp() => Process.Start(new ProcessStartInfo(OldExe, "--tray") { UseShellExecute = true })?.Dispose();

    static IEnumerable<string> Data() => Directory.Exists(Path.Combine(Old, "data"))
        ? Directory.GetFiles(Path.Combine(Old, "data"), "*", SearchOption.AllDirectories).Select(file => file.Substring(Old.Length + 1)).Where(file =>
            !file.StartsWith(@"data\webview\") && !file.StartsWith(@"data\late\") && !file.EndsWith(".tmp") && !file.EndsWith(".log") && !file.EndsWith(".log.old") && Path.GetFileName(file) is not ("gateway.pid" or "update-result.json"))
        : [];

    public static void CopyState(string target)
    {
        foreach (var name in State.Where(name => File.Exists(Path.Combine(Old, name))).Concat(Data()).ToList()) Copy(name, target);
        // The notes about connected apps name their backups by full path.
        var notes = Path.Combine(target, "data", "connections.json");
        if (File.Exists(notes)) File.WriteAllText(notes, File.ReadAllText(notes).Replace(Old.Replace(@"\", @"\\") + @"\\", target.Replace(@"\", @"\\") + @"\\"));
        // The chosen colours are kept by the window itself. Without them it starts with the usual ones.
        const string look = @"data\webview\EBWebView\Default\Local Storage\leveldb";
        try { foreach (var file in Directory.GetFiles(Path.Combine(Old, look))) if (Path.GetFileName(file) != "LOCK") Copy(Path.Combine(look, Path.GetFileName(file)), target); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* only colours */ }
    }

    static void Copy(string name, string target)
    {
        var to = Path.Combine(target, name);
        Directory.CreateDirectory(Path.GetDirectoryName(to)!);
        for (var attempt = 0; ; attempt++)
            try { File.Copy(Path.Combine(Old, name), to, true); return; }
            catch (FileNotFoundException) { return; } // the running gateway tidies up its own files
            catch (IOException) when (attempt < 8) { Thread.Sleep(200); }
    }

    /// <summary>Points what Windows knows about the old copy at the new one.</summary>
    public static void TellWindows(string exe)
    {
        using (var run = Registry.CurrentUser.OpenSubKey(Program.RunKey, true))
            if (run?.GetValue("ScaleDown") is string value && value.IndexOf(Old + @"\", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                run.SetValue("ThriftyPiggy", $"\"{exe}\" --tray --signin");
                run.DeleteValue("ScaleDown");
            }
        File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "ScaleDown.lnk"));
        Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\ScaleDownGateway", false);
        var pinned = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), @"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar");
        if (Directory.Exists(pinned)) foreach (var link in Directory.GetFiles(pinned, "*.lnk")) Program.Shortcut(link, exe, only: OldExe);
    }

    /// <summary>Waits for the old gateway to finish its replies, collects what it noted about them, and clears its folder.</summary>
    public static void Tidy(int gateway, string target)
    {
        try
        {
            using var process = Process.GetProcessById(gateway);
            if (process.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase) && !process.WaitForExit(660000)) return;
        }
        catch (ArgumentException) { /* gone already */ }
        var late = Path.Combine(Old, @"data\late");
        if (Directory.Exists(late))
        {
            Directory.CreateDirectory(Path.Combine(target, @"data\late"));
            foreach (var file in Directory.GetFiles(late, "*.json")) File.Move(file, Path.Combine(target, @"data\late", Path.GetFileName(file)));
        }
        Program.ClearProgram(Old);
        foreach (var name in new[] { "previous", @"data\webview", @"data\late" }) Program.Clear(Path.Combine(Old, name));
        File.Delete(Path.Combine(Old, "ScaleDown-Setup.exe"));
        // What the old gateway wrote for the first time while it was leaving, such as learned limits, comes along now.
        foreach (var name in Data().Where(name => !File.Exists(Path.Combine(target, name))).ToList()) Copy(name, target);
        // Nothing goes that the new folder does not have.
        foreach (var name in State.Concat(Data()).ToList()) if (File.Exists(Path.Combine(target, name))) File.Delete(Path.Combine(Old, name));
        if (!Data().Any()) Program.Clear(Path.Combine(Old, "data"));
        try { Directory.Delete(Old); } catch (IOException) { /* something else is in there, so it stays */ }
    }
}
