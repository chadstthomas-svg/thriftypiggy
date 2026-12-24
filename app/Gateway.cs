using System.Runtime.InteropServices;
using System.Diagnostics;
using System.Net.NetworkInformation;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;

namespace ThriftyPiggy;

/// <summary>Busy means it holds the port but is slow to answer, which a loaded PC can cause; it is left alone.</summary>
enum GatewayState { Up, Busy, Down }

/// <summary>Starts, watches and replaces the Node gateway. It keeps running when the app quits, because ZCode depends on it.</summary>
sealed class Gateway(string root)
{
    // A new connection each time: a kept one could still lead to a gateway that is on its way out.
    static readonly HttpClient Http = new(new SocketsHttpHandler { PooledConnectionLifetime = TimeSpan.Zero, UseProxy = false }) { Timeout = TimeSpan.FromSeconds(3) };
    public static readonly int Port = int.TryParse(Environment.GetEnvironmentVariable("GATEWAY_PORT") ?? WrittenPort(), out var port) ? port : 8788;
    public static readonly string Origin = $"http://127.0.0.1:{Port}";
#if DEBUG
    static readonly TimeSpan HungAfter = TimeSpan.FromSeconds(int.TryParse(Environment.GetEnvironmentVariable("THRIFTYPIGGY_HUNG_SECONDS"), out var seconds) ? seconds : 60);
#else
    static readonly TimeSpan HungAfter = TimeSpan.FromSeconds(60);
#endif
    /// <summary>The port setup chose, from .env next to the gateway. Older installs have none there and use 8788.</summary>
    static string? WrittenPort()
    {
        try { return FindRoot() is { } root ? File.ReadLines(Path.Combine(root, ".env")).FirstOrDefault(line => line.StartsWith("GATEWAY_PORT="))?[13..].Trim() : null; }
        catch (IOException) { return null; }
    }

    readonly SemaphoreSlim gate = new(1, 1);
    readonly List<DateTime> starts = [];
    Process? watched;
    DateTime? silentSince;

    /// <summary>Raised on a background thread the moment the watched gateway process ends.</summary>
    public event Action? Stopped;

    /// <summary>What to tell the user while the gateway cannot run, or null.</summary>
    public string? Problem { get; private set; }

    public string Root => root;
    public string Data => Environment.GetEnvironmentVariable("GATEWAY_DATA_DIR") ?? Path.Combine(root, "data");

    /// <summary>Notes starts and failures in data/app.log.</summary>
    public void Log(string text)
    {
        try
        {
            Directory.CreateDirectory(Data);
            var path = Path.Combine(Data, "app.log");
            if (new FileInfo(path) is { Exists: true, Length: > 1_000_000 }) File.Move(path, path + ".old", true);
            File.AppendAllText(path, $"{DateTime.Now:s} {text}{Environment.NewLine}");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { /* never let logging stop the app */ }
    }

    public async Task<JsonElement?> Get(string path)
    {
        try
        {
            using var document = JsonDocument.Parse(await Http.GetStringAsync(Origin + path));
            return document.RootElement.Clone();
        }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException or JsonException) { return null; }
    }

    public async Task<bool> Post(string path, object? body = null)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, Origin + path) { Content = JsonContent.Create(body ?? new { }) };
            request.Headers.Add("x-scaledown-app", "1");
            using var response = await Http.SendAsync(request);
            return response.IsSuccessStatusCode;
        }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException) { return false; }
    }

    /// <summary>Null as well when something else answers on this port.</summary>
    async Task<JsonElement?> Health() => await Get("/healthz") is { ValueKind: JsonValueKind.Object } answer && answer.TryGetProperty("scaledownKeyConfigured", out _) ? answer : null;

    static int? Pid(JsonElement? health) => health is { } value && value.TryGetProperty("pid", out var id) ? id.GetInt32() : null;

    /// <summary>Asks Windows, so the answer does not depend on how busy the gateway is.</summary>
    static bool Listening() => IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(end => end.Port == Port);

    /// <summary>Another program that listens on our port, or null if it is our own gateway or cannot be told.</summary>
    string? Stranger()
    {
        try
        {
            if (PortOwner.Find(Port) is not { } owner) return null;
            var note = Path.Combine(Data, "gateway.pid");
            if (File.Exists(note) && int.TryParse(File.ReadAllText(note), out var ours) && ours == owner) return null;
            using var process = Process.GetProcessById(owner);
            return process.ProcessName;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { return null; }
    }

    /// <summary>Checks the gateway, starts it if it is gone and replaces it if it has been stuck for a minute.</summary>
    public async Task<GatewayState> Ensure()
    {
        await gate.WaitAsync();
        try
        {
            if (Listening())
            {
                if (await Health() is { } health)
                {
                    silentSince = null;
                    Problem = null;
                    if (Pid(health) is { } pid) Watch(pid);
                    return GatewayState.Up;
                }
                silentSince ??= DateTime.UtcNow;
                // A gateway that has just started writes its note a moment later, so this waits a little.
                if (DateTime.UtcNow - silentSince > TimeSpan.FromSeconds(8) && Stranger() is { } other)
                {
                    var said = $"{other} is using port {Port}. Close it, and the gateway starts by itself.";
                    if (Problem != said) Log(said);
                    Problem = said;
                    return GatewayState.Down;
                }
                if (DateTime.UtcNow - silentSince < HungAfter) return GatewayState.Busy;
                Log($"The gateway has not answered for {HungAfter.TotalSeconds:0} seconds; replacing it.");
                silentSince = null;
                if (!End(StuckProcess())) { Log($"Port {Port} is held by a program that could not be replaced."); return GatewayState.Down; }
            }
            // Crash after crash waits longer each time, instead of spinning.
            starts.RemoveAll(at => DateTime.UtcNow - at > TimeSpan.FromMinutes(5));
            var pause = TimeSpan.FromSeconds(starts.Count switch { < 3 => 0, 3 => 10, _ => 30 });
            if (starts.Count > 0 && DateTime.UtcNow - starts[^1] < pause) return GatewayState.Down;
            Log("The gateway is not running; starting it.");
            starts.Add(DateTime.UtcNow);
            var up = await WaitUntilUp(Start());
            Problem = up ? null : "Open the logs folder from this icon's menu to see why.";
            Log(up ? "The gateway is running." : "The gateway did not start. See gateway.log.");
            return up ? GatewayState.Up : GatewayState.Down;
        }
        finally { gate.Release(); }
    }

    /// <summary>Swaps in a new gateway. The old one gives up the port at once and finishes its replies on its own.</summary>
    public async Task<string?> Restart()
    {
        await gate.WaitAsync();
        try
        {
            if (Listening())
            {
                var old = Pid(await Health());
                Unwatch();
                if (await Post("/api/handover")) Log("Restarting; the old gateway finishes its replies in progress.");
                else
                {
                    Log("Restarting a gateway that could not hand over.");
                    if (!End(old is { } id ? Node(id) : StuckProcess())) return Stranger() is { } other ? $"{other} is using port {Port}. Close it, and the gateway starts by itself." : $"Port {Port} is in use by another program.";
                }
                for (var wait = 0; wait < 50 && Listening(); wait++) await Task.Delay(100);
            }
            silentSince = null;
            return await WaitUntilUp(Start()) ? null : "The gateway did not start. Open the logs folder to see why.";
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { return error.Message; }
        finally { gate.Release(); }
    }

    void Watch(int pid)
    {
        if (watched is { } current && current.Id == pid) return;
        Unwatch();
        try
        {
            var process = Process.GetProcessById(pid);
            process.Exited += (_, _) => { if (ReferenceEquals(watched, process)) Stopped?.Invoke(); };
            watched = process;
            process.EnableRaisingEvents = true;
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { watched = null; }
    }

    void Unwatch() { var process = watched; watched = null; process?.Dispose(); }

    static Process? Node(int pid)
    {
        try
        {
            var process = Process.GetProcessById(pid);
            if (process.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase)) return process;
            process.Dispose();
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException) { /* gone */ }
        return null;
    }

    /// <summary>Finds a gateway that no longer answers from the note it left when it started.</summary>
    Process? StuckProcess()
    {
        try
        {
            var note = Path.Combine(Data, "gateway.pid");
            if (!int.TryParse(File.ReadAllText(note), out var pid) || Node(pid) is not { } process) return null;
            // Windows reuses process ids; the real one started just before it wrote the note.
            var age = File.GetLastWriteTime(note) - process.StartTime;
            if (age > TimeSpan.FromSeconds(-2) && age < TimeSpan.FromMinutes(1)) return process;
            process.Dispose();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidOperationException or System.ComponentModel.Win32Exception) { /* no usable note */ }
        return null;
    }

    bool End(Process? process)
    {
        if (process is null) return false;
        Unwatch();
        using (process)
        {
            try { process.Kill(); return process.WaitForExit(5000); }
            catch (InvalidOperationException) { return true; } // already gone
            catch (System.ComponentModel.Win32Exception) { return false; }
        }
    }

    async Task<bool> WaitUntilUp(Process started)
    {
        using (started)
        {
            var deadline = DateTime.UtcNow.AddSeconds(15);
            while (DateTime.UtcNow < deadline && !started.HasExited)
            {
                if (Listening() && Pid(await Health()) == started.Id) { Watch(started.Id); return true; }
                await Task.Delay(100);
            }
            return Listening() && await Health() is not null; // someone else started it meanwhile
        }
    }

    Process Start()
    {
        var node = FindNode() ?? throw new InvalidOperationException("Node.js was not found. Run setup again to bring it back.");
        var key = ChatKey();
        // The gateway writes data/gateway.log itself and outlives this app.
        var info = new ProcessStartInfo(node, "--env-file-if-exists=.env server.mjs") { WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = key is not null };
        if (key is not null) info.Environment["GATEWAY_KEY_STDIN"] = "1";
        var process = Process.Start(info) ?? throw new InvalidOperationException("Node.js did not start.");
        if (key is not null)
        {
            try { process.StandardInput.WriteLine(Convert.ToBase64String(key)); process.StandardInput.Close(); }
            catch (IOException) { /* it ended already; the caller notices */ }
        }
        return process;
    }

    /// <summary>The key for saved chats, locked to this Windows account. Null turns saving off.</summary>
    byte[]? ChatKey()
    {
        var purpose = "ScaleDown saved chats"u8.ToArray(); // from the app's first name; a change would lock everyone out of their saved chats
        var path = Path.Combine(Data, "chats.key");
        try
        {
            if (File.Exists(path))
            {
                try { return ProtectedData.Unprotect(File.ReadAllBytes(path), purpose, DataProtectionScope.CurrentUser); }
                catch (CryptographicException) { Log("The key for saved chats belongs to another account; making a new one."); }
            }
            var key = RandomNumberGenerator.GetBytes(32);
            Directory.CreateDirectory(Data);
            File.WriteAllBytes(path, ProtectedData.Protect(key, purpose, DataProtectionScope.CurrentUser));
            return key;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or CryptographicException) { Log($"Chats will not be saved: {error.Message}"); return null; }
    }

    /// <summary>Whether this account's own Node.js holds the port, and not a program of someone else on this PC.</summary>
    static bool OwnGateway()
    {
        try
        {
            if (PortOwner.Find(Port) is not { } owner || Node(owner) is not { } process) return false;
            using (process) return process.MainModule is not null; // Windows refuses this for other accounts
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { return false; }
    }

    /// <summary>
    /// Shows the gateway that shrunk chats are asked for by this app. It proves that this app can unlock the key they
    /// are saved with, which other programs and other people on this PC cannot do through the gateway's address.
    /// </summary>
    public string? ViewToken() => OwnGateway() && ChatKey() is { } key ? Convert.ToHexString(HMACSHA256.HashData(key, "view shrunk chats"u8)).ToLowerInvariant() : null;

    /// <summary>The Node.js that setup brought along. A copy run from the source code uses the one on this PC.</summary>
    string? FindNode() =>
        (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries).Select(folder => folder.Trim('"'))
            .Append(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs")).Prepend(Path.Combine(root, "node"))
            .Select(folder => Path.Combine(folder, "node.exe")).FirstOrDefault(File.Exists);

    /// <summary>The project folder is the first parent of the exe that holds server.mjs.</summary>
    public static string? FindRoot()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
            if (File.Exists(Path.Combine(folder.FullName, "server.mjs"))) return folder.FullName;
        return null;
    }
}

/// <summary>Asks Windows which process listens on a port of this PC.</summary>
static class PortOwner
{
    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int kind, uint reserved);

    public static int? Find(int port)
    {
        const int ipv4 = 2, listeners = 3;
        var size = 0;
        _ = GetExtendedTcpTable(IntPtr.Zero, ref size, false, ipv4, listeners, 0);
        size += 4096; // it may grow until the next call
        var table = Marshal.AllocHGlobal(size);
        try
        {
            if (GetExtendedTcpTable(table, ref size, false, ipv4, listeners, 0) != 0) return null;
            for (var row = 0; row < Marshal.ReadInt32(table); row++)
            {
                // state, local address, local port, remote address, remote port, process id
                var at = table + 4 + row * 24;
                if ((Marshal.ReadByte(at, 8) << 8 | Marshal.ReadByte(at, 9)) == port) return Marshal.ReadInt32(at, 20);
            }
            return null;
        }
        finally { Marshal.FreeHGlobal(table); }
    }
}
