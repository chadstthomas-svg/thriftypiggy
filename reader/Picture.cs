using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

namespace DocumentReader;

/// <summary>
/// Text recognition. Everything about the engine stays in this file, so another one can take its place:
/// Microsoft only promises this one to packaged apps, although it works without that.
/// </summary>
static class Picture
{
    const long MaxPixels = 120_000_000;
    /// <summary>Screenshots have small letters; the engine reads them better when they are drawn larger.</summary>
    const double Comfortable = 2400;

    static readonly Lazy<OcrEngine?> Engine = new(() =>
        OcrEngine.TryCreateFromUserProfileLanguages() ?? OcrEngine.AvailableRecognizerLanguages.Select(OcrEngine.TryCreateFromLanguage).FirstOrDefault(engine => engine is not null));

    /// <summary>A picture is one page; a scanned TIFF or an animation has several.</summary>
    public static async Task<Document> Pages(byte[] bytes, Range range)
    {
        using var stream = new MemoryStream(bytes, false).AsRandomAccessStream();
        var decoder = await Decoder(stream);
        // An animation repeats itself; its first picture is enough.
        var count = decoder.DecoderInformation?.CodecId == BitmapDecoder.TiffDecoderId ? (int)decoder.FrameCount : 1;
        var pages = new List<Page>();
        for (var number = range.From; number <= Math.Min(count, range.To) && !range.Over; number++)
            pages.Add(new Page(number, await Recognise(await decoder.GetFrameAsync((uint)number - 1)), true));
        return new Document("picture", count > 1 ? "page" : "picture", count, pages);
    }

    public static async Task<string> Text(IRandomAccessStream stream) => await Recognise(await (await Decoder(stream)).GetFrameAsync(0));

    static async Task<BitmapDecoder> Decoder(IRandomAccessStream stream)
    {
        try { return await BitmapDecoder.CreateAsync(stream); }
        catch (Exception error) when (error is not OutOfMemoryException) { throw new ReadProblem("This picture is damaged or in a format Windows cannot open."); }
    }

    static async Task<string> Recognise(BitmapFrame frame)
    {
        var engine = Engine.Value ?? throw new ReadProblem("Windows has no language for text recognition yet. Add one in Windows under Time & language.");
        if ((long)frame.PixelWidth * frame.PixelHeight > MaxPixels) throw new ReadProblem("This picture is too large to read.");
        double longest = Math.Max(frame.PixelWidth, frame.PixelHeight);
        var scale = Math.Min(longest < Comfortable ? Math.Min(3, Comfortable / longest) : 1, Math.Min(OcrEngine.MaxImageDimension, 8000) / longest);
        var (width, height) = ((uint)Math.Max(1, frame.PixelWidth * scale), (uint)Math.Max(1, frame.PixelHeight * scale));
        // The engine refuses pictures of a few pixels, and there is nothing to read in them.
        if (Math.Min(width, height) < 40) return "";

        var data = await frame.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied, new BitmapTransform { ScaledWidth = width, ScaledHeight = height, InterpolationMode = BitmapInterpolationMode.Cubic }, ExifOrientationMode.RespectExifOrientation, ColorManagementMode.DoNotColorManage);
        if (frame.OrientedPixelWidth != frame.PixelWidth) (width, height) = (height, width);
        var pixels = data.DetachPixelData();
        // See-through parts become white, as on a page. Left alone they would be black behind black letters.
        for (var at = 0; at < pixels.Length; at += 4)
        {
            var rest = (byte)(255 - pixels[at + 3]);
            if (rest == 0) continue;
            pixels[at] += rest; pixels[at + 1] += rest; pixels[at + 2] += rest; pixels[at + 3] = 255;
        }
        using var bitmap = SoftwareBitmap.CreateCopyFromBuffer(pixels.AsBuffer(), BitmapPixelFormat.Bgra8, (int)width, (int)height, BitmapAlphaMode.Premultiplied);
        return Join(await engine.RecognizeAsync(bitmap), engine.RecognizerLanguage.LanguageTag);
    }

    sealed class Line(Rect box, string text) { public Rect Box = box; public string Text = text; }

    // The engine sometimes cuts one line in two and gives the end much later. Pieces that directly
    // continue a line are put back; columns, which are further apart, stay separate.
    static string Join(OcrResult result, string language)
    {
        var space = language.StartsWith("zh") || language.StartsWith("ja") ? "" : " ";
        var lines = new List<Line>();
        foreach (var line in result.Lines)
        {
            var box = line.Words.Select(word => word.BoundingRect).Aggregate((all, word) => { all.Union(word); return all; });
            var text = string.Join(space, line.Words.Select(word => word.Text));
            var before = lines.LastOrDefault(other => box.Left >= other.Box.Right - 2 && box.Left - other.Box.Right < box.Height * 1.6
                && Math.Min(box.Bottom, other.Box.Bottom) - Math.Max(box.Top, other.Box.Top) > Math.Min(box.Height, other.Box.Height) * 0.6);
            if (before is null) lines.Add(new Line(box, text));
            else { before.Text += space + text; before.Box.Union(box); }
        }
        return string.Join('\n', lines.Select(line => line.Text));
    }
}
