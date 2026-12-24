using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace DocumentReader;

/// <summary>One page, slide, sheet or part. Scanned means its text was recognised from a picture, so it may contain mistakes.</summary>
record Page(int Number, string Text, bool Scanned = false, string? Name = null);

/// <summary>Unit says what Pages are: page, slide, sheet, part or picture. Total counts all of them, also the ones not asked for.</summary>
record Document(string Kind, string Unit, int Total, List<Page> Pages);

/// <summary>What to read: From and To are inclusive, and reading stops early once Until has passed.</summary>
record Range(int From, int To, DateTime Until)
{
    public bool Has(int number) => number >= From && number <= To;
    public bool Over => DateTime.UtcNow > Until;
}

/// <summary>A problem worth telling the user about in these words.</summary>
sealed class ReadProblem(string message) : Exception(message);

/// <summary>
/// Answers one JSON line with another: {"id", "path" or "data", "name", "from", "to", "seconds"} in,
/// {"id", "kind", "unit", "total", "pages"} or {"id", "error"} out. Ends when its input ends.
/// Nothing is written to disk, and nothing in a document is ever followed or run.
/// </summary>
static class Program
{
    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    sealed record Request(string Id, string? Path, string? Data, string? Name, int? From, int? To, int? Seconds);

    static async Task Main()
    {
        using var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false), false, 1 << 16);
        await using var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        while (await input.ReadLineAsync() is { } line)
        {
            if (line.Length == 0) continue;
            await output.WriteLineAsync(await Answer(line));
        }
    }

    static async Task<string> Answer(string line)
    {
        var id = "";
        try
        {
            var request = JsonSerializer.Deserialize<Request>(line, Json)!;
            id = request.Id;
            var (bytes, name) = request.Path is { } path ? await Files.Open(path) : (Convert.FromBase64String(request.Data ?? ""), request.Name ?? "");
            var from = Math.Max(1, request.From ?? 1);
            var document = await Files.Read(bytes, name, new Range(from, Math.Max(from, request.To ?? int.MaxValue), DateTime.UtcNow.AddSeconds(request.Seconds ?? 60)));
            return JsonSerializer.Serialize(new { id, document.Kind, document.Unit, document.Total, document.Pages }, Json);
        }
        catch (ReadProblem problem) { return JsonSerializer.Serialize(new { id, error = problem.Message }, Json); }
        // Whatever a damaged file sets off, the next one must still be read.
        catch (Exception error) { return JsonSerializer.Serialize(new { id, error = "This file could not be read. It may be damaged.", detail = error.GetType().Name }, Json); }
    }
}
