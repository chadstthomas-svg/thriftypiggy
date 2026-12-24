using System.Globalization;
using System.Runtime.InteropServices.WindowsRuntime;
using UglyToad.PdfPig;
using UglyToad.PdfPig.DocumentLayoutAnalysis.TextExtractor;
using UglyToad.PdfPig.Exceptions;
using Windows.Storage.Streams;

namespace DocumentReader;

/// <summary>Uses a PDF's own text. A page without any, such as a scan, is drawn and read as a picture.</summary>
static class Pdf
{
    const int FewLetters = 30;

    public static async Task<Document> Read(byte[] bytes, Range range)
    {
        PdfDocument document;
        try { document = PdfDocument.Open(bytes, new ParsingOptions { UseLenientParsing = true, SkipMissingFonts = true }); }
        catch (PdfDocumentEncryptedException) { throw new ReadProblem("This PDF is protected with a password. Save a copy without one first."); }
        using (document)
        {
            Windows.Data.Pdf.PdfDocument? drawing = null;
            var pages = new List<Page>();
            for (var number = range.From; number <= Math.Min(document.NumberOfPages, range.To) && !range.Over; number++)
            {
                var text = Own(document, number);
                var scanned = false;
                if (text.Count(char.IsLetterOrDigit) < FewLetters || Garbled(text))
                {
                    drawing ??= await Drawing(bytes);
                    var seen = drawing is null ? "" : await Recognise(drawing, number);
                    if (seen.Length > text.Length || (Garbled(text) && seen.Length > 0)) (text, scanned) = (seen, true);
                }
                pages.Add(new Page(number, text, scanned));
            }
            return new Document("pdf", "page", document.NumberOfPages, pages);
        }
    }

    static string Own(PdfDocument document, int number)
    {
        try { return ContentOrderTextExtractor.GetText(document.GetPage(number), true).ReplaceLineEndings("\n").Trim(); }
        catch (Exception error) when (error is not OutOfMemoryException) { return ""; } // one bad page; it can still be drawn
    }

    /// <summary>Some PDFs draw letters without saying which they are, which gives symbols instead of words.</summary>
    static bool Garbled(string text) => text.Length > 0 && text.Count(letter => letter == '\uFFFD' || (char.IsControl(letter) && letter is not ('\n' or '\t')) || char.GetUnicodeCategory(letter) == UnicodeCategory.PrivateUse) > text.Length / 5;

    static async Task<Windows.Data.Pdf.PdfDocument?> Drawing(byte[] bytes)
    {
        try { return await Windows.Data.Pdf.PdfDocument.LoadFromStreamAsync(new MemoryStream(bytes, false).AsRandomAccessStream()); }
        catch (Exception error) when (error is not OutOfMemoryException) { return null; }
    }

    static async Task<string> Recognise(Windows.Data.Pdf.PdfDocument drawing, int number)
    {
        if (number > drawing.PageCount) return "";
        using var page = drawing.GetPage((uint)number - 1);
        using var picture = new InMemoryRandomAccessStream();
        // About 240 dots per inch for a letter page, and never a giant picture for a poster.
        var scale = Math.Min(2.5, 4000 / Math.Max(page.Size.Width, page.Size.Height));
        await page.RenderToStreamAsync(picture, new Windows.Data.Pdf.PdfPageRenderOptions { DestinationWidth = (uint)Math.Max(1, page.Size.Width * scale) });
        return await Picture.Text(picture);
    }
}
