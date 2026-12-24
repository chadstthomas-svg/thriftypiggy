using System.Net.Http.Json;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Diagnostics;

namespace ThriftyPiggy;

/// <summary>Finds new versions among this project's public releases on GitHub and installs them. It needs no account and sends nothing about this PC.</summary>
sealed class Updater(Gateway gateway)
{
    static readonly string FileName = $"ThriftyPiggy-Setup-{(RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "arm64" : "x64")}.exe";
#if DEBUG
    static readonly string Api = Environment.GetEnvironmentVariable("THRIFTYPIGGY_TEST_RELEASES") ?? "https://api.github.com";
    static readonly string Files = Environment.GetEnvironmentVariable("THRIFTYPIGGY_TEST_RELEASES") ?? "https://github.com";
#else
    const string Api = "https://api.github.com", Files = "https://github.com";
#endif
    static readonly HttpClient Http = Client();
    readonly string? repository = Repository(gateway.Root);
    string? digest, address;

    /// <summary>idle, checking, current, available, installing or failed.</summary>
    public string Status { get; private set; } = "idle";
    public string? Version { get; private set; }
    public string? Problem { get; private set; }
    public DateTime Checked { get; private set; } = DateTime.MinValue;
    bool Busy => Status is "checking" or "installing";

    static HttpClient Client()
    {
        var client = new HttpClient { Timeout = TimeSpan.FromMinutes(20) };
        client.DefaultRequestHeaders.Add("User-Agent", "ThriftyPiggy"); // GitHub refuses requests without one
        return client;
    }

    public async Task Check()
    {
        if (Busy) return;
        (Status, Problem) = ("checking", null);
        Checked = DateTime.UtcNow;
        try
        {
            if (repository is null) throw new InvalidOperationException("This copy does not know where its updates are published.");
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            using var response = await Http.GetAsync($"{Api}/repos/{repository}/releases/latest", limit.Token);
            if (response.StatusCode == System.Net.HttpStatusCode.NotFound) { (Status, Version) = ("current", null); return; } // nothing published yet
            if (!response.IsSuccessStatusCode) throw new InvalidOperationException("GitHub did not answer as expected. Try again later.");
            var release = await response.Content.ReadFromJsonAsync<JsonElement>(limit.Token);
            var asset = release.GetProperty("assets").EnumerateArray().FirstOrDefault(asset => asset.GetProperty("name").GetString() == FileName);
            Version = release.GetProperty("tag_name").GetString()?.TrimStart('v');
            var there = asset.ValueKind == JsonValueKind.Object;
            digest = there && asset.TryGetProperty("digest", out var value) ? value.GetString() : null;
            address = there ? asset.GetProperty("browser_download_url").GetString() : null;
            var newer = System.Version.TryParse(Version, out var latest) && latest > System.Version.Parse(Application.ProductVersion);
            Status = newer && there ? "available" : "current";
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException) { (Status, Problem) = ("failed", "GitHub could not be reached."); }
        catch (Exception error) when (error is InvalidOperationException or JsonException or KeyNotFoundException) { (Status, Problem) = ("failed", error is InvalidOperationException ? error.Message : "GitHub's answer could not be read."); }
    }

    /// <summary>Downloads the new setup, compares it with GitHub's checksum and starts it. Setup then replaces this app.</summary>
    public async Task Install()
    {
        if (Status != "available") return;
        Status = "installing";
        var folder = Path.Combine(Path.GetTempPath(), $"thriftypiggy-update-{Guid.NewGuid():N}");
        try
        {
            if (address?.StartsWith($"{Files}/{repository}/releases/download/", StringComparison.OrdinalIgnoreCase) != true) throw new InvalidOperationException("The download is not where it should be, so it was not started.");
            Directory.CreateDirectory(folder);
            var file = Path.Combine(folder, FileName);
            using (var response = await Http.GetAsync(address, HttpCompletionOption.ResponseHeadersRead))
            {
                if (!response.IsSuccessStatusCode) throw new InvalidOperationException("The download did not finish.");
                await using var target = File.Create(file);
                await response.Content.CopyToAsync(target);
            }
            string actual;
            await using (var stream = File.OpenRead(file)) actual = $"sha256:{Convert.ToHexString(await SHA256.HashDataAsync(stream))}";
            if (!actual.Equals(digest, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("The downloaded file does not match GitHub's checksum, so it was not installed.");
            using var setup = Process.Start(new ProcessStartInfo(file, "--quiet") { UseShellExecute = true }) ?? throw new InvalidOperationException("Setup did not start.");
            gateway.Log($"Installing version {Version}");
            // Setup ends this app when it takes over. Still being here means it could not.
            await setup.WaitForExitAsync();
            Status = setup.ExitCode == 0 ? "current" : throw new InvalidOperationException("The update could not be installed.");
        }
        catch (Exception error) when (error is InvalidOperationException or HttpRequestException or OperationCanceledException or IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            gateway.Log($"Update failed: {error.Message}");
            (Status, Problem) = ("failed", error is HttpRequestException or OperationCanceledException ? "The download did not finish." : error.Message);
            try { Directory.Delete(folder, true); } catch (IOException) { /* Windows clears its temp folder */ }
        }
    }

    static string? Repository(string root)
    {
        try
        {
            using var package = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, "package.json")));
            return package.RootElement.TryGetProperty("repository", out var value) ? value.GetString()?.Replace("github:", "") : null;
        }
        catch (Exception error) when (error is IOException or JsonException) { return null; }
    }
}
