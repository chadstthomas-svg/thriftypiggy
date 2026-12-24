using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;

namespace DocumentReader;

/// <summary>Opens a file, works out what it really is and hands it to the right reader.</summary>
static partial class Files
{
    const long MaxBytes = 100 * 1024 * 1024;
    /// <summary>About the length of a printed page, for files that have none.</summary>
    const int PartLength = 3500;
    static readonly HashSet<string> Text = [".txt", ".md", ".markdown", ".csv", ".tsv", ".log", ".html", ".htm"];
    static readonly HashSet<string> Known = [.. Text, ".pdf", ".docx", ".docm", ".xlsx", ".xlsm", ".pptx", ".pptm", ".png", ".jpg", ".jpeg", ".jfif", ".gif", ".bmp", ".tif", ".tiff", ".webp", ".heic"];

    /// <summary>Reads a file from this PC. Only documents and pictures, never settings or key files.</summary>
    public static async Task<(byte[] Bytes, string Name)> Open(string path)
    {
        // Asking for a file on another computer would send this account's sign-in there.
        if (path.Length < 4 || !char.IsAsciiLetter(path[0]) || path[1] != ':' || path[2] is not ('\\' or '/') || path.IndexOf(':', 2) >= 0) throw new ReadProblem("Give the full path of a file on this PC, such as C:\\Users\\me\\Documents\\report.pdf.");
        var full = Path.GetFullPath(path);
        var extension = Path.GetExtension(full).ToLowerInvariant();
        if (extension is ".doc" or ".xls" or ".ppt") throw new ReadProblem($"This is the old {extension} format. Save it as {extension}x first.");
        if (!Known.Contains(extension)) throw new ReadProblem("Only documents and pictures can be read: PDF, Word, Excel, PowerPoint, HTML, CSV, text and common picture formats.");
        try
        {
            var info = new FileInfo(full);
            if (!info.Exists) throw new ReadProblem("There is no file at that path.");
            if (info.Length > MaxBytes) throw new ReadProblem("This file is larger than 100 MB.");
            // The file may be open in Word or Excel at the moment.
            await using var stream = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var bytes = new byte[stream.Length];
            await stream.ReadExactlyAsync(bytes);
            return (bytes, info.Name);
        }
        catch (UnauthorizedAccessException) { throw new ReadProblem("Windows does not allow this file to be opened."); }
        catch (IOException) { throw new ReadProblem("This file is in use by another program or cannot be reached."); }
    }

    public static async Task<Document> Read(byte[] bytes, string name, Range range)
    {
        if (bytes.Length == 0) throw new ReadProblem("This file is empty.");
        if (bytes.Length > MaxBytes) throw new ReadProblem("This file is larger than 100 MB.");
        bool Starts(string sign, int at = 0) => bytes.Length >= at + sign.Length && Encoding.Latin1.GetString(bytes, at, sign.Length) == sign;

        if (Encoding.Latin1.GetString(bytes, 0, Math.Min(bytes.Length, 1024)).Contains("%PDF-")) return await Pdf.Read(bytes, range);
        if (Starts("PK\x03\x04"))
        {
            using var zip = new ZipArchive(new MemoryStream(bytes, false));
            return await Office.Read(zip, range);
        }
        if (Starts("\xD0\xCF\x11\xE0")) throw new ReadProblem("This is an old or password-protected Office file. Save it as .docx, .xlsx or .pptx without a password first.");
        if (Starts("\x89PNG") || Starts("\xFF\xD8\xFF") || Starts("GIF8") || Starts("BM") || Starts("II*\0") || Starts("MM\0*") || (Starts("RIFF") && Starts("WEBP", 8)) || Starts("ftyp", 4))
        {
            var pages = await Picture.Pages(bytes, range);
            return pages with { Kind = "picture" };
        }

        var extension = Path.GetExtension(name).ToLowerInvariant();
        if (!Text.Contains(extension)) throw new ReadProblem("This kind of file cannot be read.");
        var text = Decode(bytes);
        if (text.Contains('\0')) throw new ReadProblem("This file does not contain readable text.");
        return Parts("text", extension is ".html" or ".htm" ? FromHtml(text) : text, range);
    }

    static string Decode(byte[] bytes)
    {
        if (bytes is [0xFF, 0xFE, ..]) return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
        if (bytes is [0xFE, 0xFF, ..]) return Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);
        var skip = bytes is [0xEF, 0xBB, 0xBF, ..] ? 3 : 0;
        try { return new UTF8Encoding(false, true).GetString(bytes, skip, bytes.Length - skip); }
        catch (DecoderFallbackException) { return CodePagesEncodingProvider.Instance.GetEncoding(1252)!.GetString(bytes); }
    }

    static string FromHtml(string html)
    {
        html = Hidden().Replace(html, " ");
        html = Space().Replace(html, " ");
        html = Breaks().Replace(html, "\n");
        html = Cells().Replace(html, " | ");
        html = WebUtility.HtmlDecode(Tags().Replace(html, ""));
        return BlankLines().Replace(string.Join('\n', html.Split('\n').Select(line => line.Trim())), "\n\n").Trim();
    }

    /// <summary>Splits running text into parts at line ends, so a long file can be read piece by piece.</summary>
    public static Document Parts(string kind, string text, Range range, string unit = "part") => Parts(kind, [(null, text)], range, unit);

    public static Document Parts(string kind, IEnumerable<(string? Name, string Text)> sections, Range range, string unit)
    {
        var pages = new List<Page>();
        var number = 0;
        foreach (var (name, section) in sections)
        {
            var text = section.ReplaceLineEndings("\n").TrimEnd();
            for (var start = 0; start < text.Length || start == 0;)
            {
                var end = Math.Min(text.Length, start + PartLength);
                if (end < text.Length && text.LastIndexOf('\n', end - 1, end - start) is var line && line > start + PartLength / 2) end = line + 1;
                if (range.Has(++number)) pages.Add(new Page(number, text[start..end].Trim('\n'), Name: name));
                if (end == text.Length) break;
                start = end;
            }
        }
        return new Document(kind, unit, number, pages);
    }

    [GeneratedRegex(@"<!--.*?-->|<(script|style|template|noscript|svg|head)\b.*?</\1\s*>", RegexOptions.IgnoreCase | RegexOptions.Singleline)] private static partial Regex Hidden();
    [GeneratedRegex(@"\s+")] private static partial Regex Space();
    [GeneratedRegex(@"<(?:br|/p|/div|/li|/tr|/h[1-6]|/section|/article|/table|/ul|/ol|/blockquote|/pre)\b[^>]*>", RegexOptions.IgnoreCase)] private static partial Regex Breaks();
    [GeneratedRegex(@"</t[dh]\s*>(?=\s*<t[dh]\b)", RegexOptions.IgnoreCase)] private static partial Regex Cells();
    [GeneratedRegex(@"<[^>]*>")] private static partial Regex Tags();
    [GeneratedRegex(@"\n{3,}")] private static partial Regex BlankLines();
}
