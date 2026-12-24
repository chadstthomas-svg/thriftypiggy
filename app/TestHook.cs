#if DEBUG
using System.Net;
using System.Text;

namespace ThriftyPiggy;

/// <summary>Lets app/e2e.mjs press buttons and take pictures of the real windows. Debug builds only.</summary>
static class TestHook
{
    public static async Task Serve(string port, MainWindow window, TrayPanel panel)
    {
        using var listener = new HttpListener();
        listener.Prefixes.Add($"http://127.0.0.1:{port}/");
        listener.Start();
        while (true)
        {
            var context = await listener.GetContextAsync();
            var path = context.Request.Url!.AbsolutePath;
            WebWindow target = path.StartsWith("/tray") ? panel : window;
            using var result = new MemoryStream();
            try
            {
                if (path.EndsWith("/show")) panel.Toggle();
                else if (path.EndsWith("/visible")) result.Write(Encoding.UTF8.GetBytes(target.Visible ? "true" : "false"));
                else if (path.EndsWith("/picture")) await target.Picture(result);
                else
                {
                    // A page that is just being replaced never answers. The test asks again.
                    var script = target.Run(await new StreamReader(context.Request.InputStream).ReadToEndAsync());
                    if (await Task.WhenAny(script, Task.Delay(4000)) != script) throw new TimeoutException("The page did not answer.");
                    result.Write(Encoding.UTF8.GetBytes(await script));
                }
            }
            catch (Exception error) { context.Response.StatusCode = 500; result.Write(Encoding.UTF8.GetBytes(error.Message)); }
            result.Position = 0;
            await result.CopyToAsync(context.Response.OutputStream);
            context.Response.Close();
        }
    }
}
#endif
