using System.Globalization;
using System.IO.Compression;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;

namespace DocumentReader;

/// <summary>Word, Excel and PowerPoint files are zip files with XML inside, so no Office is needed to read them.</summary>
static partial class Office
{
    const long MaxUnpacked = 200 * 1024 * 1024;
    const int MaxPictures = 25;
    static readonly XNamespace W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    static readonly XNamespace S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    static readonly XNamespace P = "http://schemas.openxmlformats.org/presentationml/2006/main";
    static readonly XNamespace A = "http://schemas.openxmlformats.org/drawingml/2006/main";
    static readonly XNamespace R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    static readonly XNamespace Mc = "http://schemas.openxmlformats.org/markup-compatibility/2006";

    public static async Task<Document> Read(ZipArchive zip, Range range)
    {
        if (zip.GetEntry("word/document.xml") is not null) return await Word(zip, range);
        if (zip.GetEntry("xl/workbook.xml") is not null) return Excel(zip, range);
        if (zip.GetEntry("ppt/presentation.xml") is not null) return await PowerPoint(zip, range);
        throw new ReadProblem("This kind of file cannot be read.");
    }

    // ── shared ──
    static XElement? Xml(ZipArchive zip, string name)
    {
        if (zip.GetEntry(name) is not { } entry) return null;
        if (entry.Length > MaxUnpacked) throw new ReadProblem("This file is too large to read.");
        // No outside references, so a document can never make this program fetch or open anything.
        using var reader = XmlReader.Create(entry.Open(), new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = MaxUnpacked });
        return XDocument.Load(reader).Root;
    }

    /// <summary>What the ids inside a part stand for: id -> file in the zip.</summary>
    static Dictionary<string, string> Links(ZipArchive zip, string part)
    {
        var folder = part[..part.LastIndexOf('/')];
        var links = new Dictionary<string, string>();
        foreach (var link in Xml(zip, $"{folder}/_rels/{part[(part.LastIndexOf('/') + 1)..]}.rels")?.Elements() ?? [])
            if ((string?)link.Attribute("TargetMode") != "External" && (string?)link.Attribute("Id") is { } id && (string?)link.Attribute("Target") is { } target)
                links[id] = target.StartsWith('/') ? target[1..] : new Uri(new Uri($"zip://z/{folder}/"), target).AbsolutePath[1..];
        return links;
    }

    /// <summary>The same content is stored twice for old programs; only the first version counts.</summary>
    static IEnumerable<XElement> Inside(XElement element)
    {
        foreach (var child in element.Elements().Where(child => child.Name != Mc + "Fallback"))
        {
            yield return child;
            foreach (var deeper in Inside(child)) yield return deeper;
        }
    }

    sealed class Pictures(ZipArchive zip, Dictionary<string, string> links, Range range)
    {
        int left = MaxPictures;

        /// <summary>The text in the pictures of this element, for documents made of pasted screenshots or scans.</summary>
        public async Task<string> In(XElement element)
        {
            var found = new StringBuilder();
            foreach (var id in Inside(element).Where(item => item.Name == A + "blip").Select(item => (string?)item.Attribute(R + "embed")))
            {
                if (id is null || left-- <= 0 || range.Over || !links.TryGetValue(id, out var name) || zip.GetEntry(name) is not { Length: < 40_000_000 } entry) continue;
                try
                {
                    var copy = new MemoryStream();
                    await using (var source = entry.Open()) await source.CopyToAsync(copy);
                    var text = await Picture.Text(copy.AsRandomAccessStream());
                    if (text.Length > 0) found.Append($"\n[Picture, text recognised:\n{text}]");
                }
                catch (Exception error) when (error is ReadProblem or InvalidDataException) { /* a drawing format Windows cannot show */ }
            }
            return found.ToString();
        }
    }

    // ── Word ──
    static async Task<Document> Word(ZipArchive zip, Range range)
    {
        var pictures = new Pictures(zip, Links(zip, "word/document.xml"), range);
        var text = new StringBuilder();
        await Blocks(Xml(zip, "word/document.xml")?.Element(W + "body"), text, pictures);
        foreach (var (file, note) in new[] { ("word/footnotes.xml", "footnote"), ("word/endnotes.xml", "endnote") })
            foreach (var item in Xml(zip, file)?.Elements(W + note).Where(item => item.Attribute(W + "type") is null) ?? [])
                text.Append($"[{note} {(string?)item.Attribute(W + "id")}] {string.Join(' ', item.Elements(W + "p").Select(Paragraph))}\n");
        return Files.Parts("word", BlankLines().Replace(text.ToString(), "\n\n"), range);
    }

    static async Task Blocks(XElement? parent, StringBuilder text, Pictures pictures)
    {
        foreach (var block in parent?.Elements() ?? [])
        {
            if (block.Name == W + "p")
            {
                var style = (string?)block.Element(W + "pPr")?.Element(W + "pStyle")?.Attribute(W + "val") ?? "";
                var line = Paragraph(block);
                if (line.Length > 0 && Heading().Match(style) is { Success: true } heading) line = $"{new string('#', int.Parse(heading.Groups[1].Value))} {line}";
                else if (line.Length > 0 && block.Element(W + "pPr")?.Element(W + "numPr") is not null) line = $"- {line}";
                text.Append(line).Append(await pictures.In(block)).Append('\n');
            }
            else if (block.Name == W + "tbl")
                foreach (var row in block.Elements(W + "tr"))
                    text.Append(string.Join(" | ", row.Elements(W + "tc").Select(cell => string.Join(' ', cell.Descendants(W + "p").Select(Paragraph)).Trim()))).Append(await pictures.In(row)).Append('\n');
            else if (block.Name == W + "sdt") await Blocks(block.Element(W + "sdtContent"), text, pictures);
        }
    }

    static string Paragraph(XElement paragraph) => string.Concat(Inside(paragraph).Select(item =>
        item.Name == W + "t" ? item.Value : item.Name == W + "tab" && item.Parent?.Name == W + "r" ? "\t" : item.Name == W + "br" || item.Name == W + "cr" ? "\n" : "")).Trim();

    // ── Excel ──
    static Document Excel(ZipArchive zip, Range range)
    {
        var shared = Xml(zip, "xl/sharedStrings.xml")?.Elements(S + "si").Select(Words).ToArray() ?? [];
        var dates = DateStyles(Xml(zip, "xl/styles.xml"));
        var links = Links(zip, "xl/workbook.xml");
        var workbook = Xml(zip, "xl/workbook.xml")!;
        var from1904 = (string?)workbook.Element(S + "workbookPr")?.Attribute("date1904") is "1" or "true";
        var sheets = workbook.Element(S + "sheets")!.Elements(S + "sheet").Select(sheet =>
        {
            var name = (string?)sheet.Attribute("name");
            var data = links.TryGetValue((string?)sheet.Attribute(R + "id") ?? "", out var file) ? Xml(zip, file)?.Element(S + "sheetData") : null;
            var text = new StringBuilder();
            foreach (var row in data?.Elements(S + "row") ?? [])
            {
                var cells = new List<string>();
                foreach (var cell in row.Elements(S + "c"))
                {
                    // Empty cells are left out of the file, and without them later values would slide under the wrong heading.
                    if ((string?)cell.Attribute("r") is { } place) for (var column = Column(place); cells.Count < Math.Min(column, 200);) cells.Add("");
                    cells.Add(Value(cell, shared, dates, from1904));
                }
                while (cells.Count > 0 && cells[^1].Length == 0) cells.RemoveAt(cells.Count - 1);
                if (cells.Count > 0) text.Append(string.Join('\t', cells)).Append('\n');
            }
            return (name, text.ToString());
        });
        return Files.Parts("excel", sheets, range, "part");
    }

    static string Words(XElement item) => string.Concat(item.Descendants(S + "t").Where(text => text.Parent?.Name != S + "rPh").Select(text => text.Value)).ReplaceLineEndings(" ");

    /// <summary>A -> 0, B -> 1, AA -> 26.</summary>
    static int Column(string place) => place.TakeWhile(char.IsAsciiLetter).Aggregate(0, (sum, letter) => sum * 26 + char.ToUpperInvariant(letter) - 'A' + 1) - 1;

    static string Value(XElement cell, string[] shared, HashSet<int> dates, bool from1904)
    {
        var raw = cell.Element(S + "v")?.Value ?? "";
        switch ((string?)cell.Attribute("t"))
        {
            case "s": return int.TryParse(raw, out var index) && index >= 0 && index < shared.Length ? shared[index] : "";
            case "inlineStr": return cell.Element(S + "is") is { } inline ? Words(inline) : "";
            case "b": return raw == "1" ? "TRUE" : "FALSE";
            case "str" or "e" or "d": return raw.ReplaceLineEndings(" ");
        }
        if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)) return raw;
        // Excel stores days as plain numbers; only the cell's format says that 46380 is a day.
        if (dates.Contains((int?)cell.Attribute("s") ?? 0) && number is >= 0 and < 2958466)
        {
            var day = DateTime.FromOADate(number + (from1904 ? 1462 : 0));
            return number < 1 ? day.ToString("HH:mm:ss") : day.ToString(day.TimeOfDay == TimeSpan.Zero ? "yyyy-MM-dd" : "yyyy-MM-dd HH:mm");
        }
        return number.ToString("G15", CultureInfo.InvariantCulture); // 0.1 rather than 0.10000000000000001
    }

    static HashSet<int> DateStyles(XElement? styles)
    {
        var custom = styles?.Element(S + "numFmts")?.Elements().ToDictionary(format => (int)format.Attribute("numFmtId")!, format => Quoted().Replace((string?)format.Attribute("formatCode") ?? "", "")) ?? [];
        bool IsDate(int id) => id is (>= 14 and <= 22) or (>= 45 and <= 47) || (custom.TryGetValue(id, out var code) && DateLetters().IsMatch(code));
        return [.. styles?.Element(S + "cellXfs")?.Elements().Select((style, index) => (index, id: (int?)style.Attribute("numFmtId") ?? 0)).Where(style => IsDate(style.id)).Select(style => style.index) ?? []];
    }

    // ── PowerPoint ──
    static async Task<Document> PowerPoint(ZipArchive zip, Range range)
    {
        var links = Links(zip, "ppt/presentation.xml");
        var slides = Xml(zip, "ppt/presentation.xml")!.Element(P + "sldIdLst")?.Elements(P + "sldId").Select(slide => links.GetValueOrDefault((string?)slide.Attribute(R + "id") ?? "")).OfType<string>().ToList() ?? [];
        var pages = new List<Page>();
        for (var number = range.From; number <= Math.Min(slides.Count, range.To) && !range.Over; number++)
        {
            var slide = Xml(zip, slides[number - 1]);
            if (slide is null) continue;
            var parts = Links(zip, slides[number - 1]);
            var text = Lines(slide) + await new Pictures(zip, parts, range).In(slide);
            var notes = parts.Values.FirstOrDefault(file => file.Contains("/notesSlide"));
            if (notes is not null && Xml(zip, notes) is { } page && Lines(page, notesOnly: true) is { Length: > 0 } said) text += $"\nNotes: {said}";
            pages.Add(new Page(number, text.Trim()));
        }
        return new Document("powerpoint", "slide", slides.Count, pages);
    }

    static string Lines(XElement slide, bool notesOnly = false)
    {
        var text = new StringBuilder();
        foreach (var shape in Inside(slide).Where(item => item.Name == P + "sp" || item.Name == A + "tbl"))
        {
            // A notes page also repeats the slide number and a small copy of the slide.
            if (notesOnly && (string?)shape.Element(P + "nvSpPr")?.Element(P + "nvPr")?.Element(P + "ph")?.Attribute("type") != "body") continue;
            if (shape.Name == A + "tbl") foreach (var row in shape.Elements(A + "tr")) text.Append(string.Join(" | ", row.Elements(A + "tc").Select(cell => string.Join(' ', cell.Descendants(A + "p").Select(Line))))).Append('\n');
            else foreach (var line in shape.Descendants(A + "p").Select(Line).Where(line => line.Length > 0)) text.Append(line).Append('\n');
        }
        return text.ToString().TrimEnd();
    }

    static string Line(XElement paragraph) => string.Concat(paragraph.Descendants().Select(item => item.Name == A + "t" ? item.Value : item.Name == A + "br" ? "\n" : "")).Trim();

    [GeneratedRegex(@"^(?:Heading|heading|berschrift)\s?([1-6])$")] private static partial Regex Heading();
    [GeneratedRegex("\"[^\"]*\"|\\\\.|\\[[^\\]]*\\]")] private static partial Regex Quoted();
    [GeneratedRegex("[ymdhs]", RegexOptions.IgnoreCase)] private static partial Regex DateLetters();
    [GeneratedRegex(@"\n{3,}")] private static partial Regex BlankLines();
}
