using System.Drawing;
using System.Windows.Forms;

namespace ThriftyPiggy.Setup;

/// <summary>What someone sees who opens setup by hand: a question, then progress, then how it went.</summary>
sealed class SetupWindow : Form
{
    readonly Label heading = new() { Font = new Font("Segoe UI Semibold", 13f), AutoSize = false, Bounds = new(88, 20, 392, 30) };
    readonly Label text = new() { AutoSize = false, Bounds = new(90, 56, 390, 104) };
    readonly ProgressBar bar = new() { Style = ProgressBarStyle.Marquee, MarqueeAnimationSpeed = 25, Bounds = new(92, 136, 384, 8), Visible = false };
    readonly Button yes = new() { Bounds = new(268, 176, 102, 32) }, no = new() { Bounds = new(378, 176, 102, 32) };

    public int Code { get; private set; } = 1;

    public SetupWindow(bool uninstall, string question, string details, Action work, string? done)
    {
        SuspendLayout();
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        Font = new Font("Segoe UI", 9.5f);
        BackColor = Color.White;
        ClientSize = new Size(500, 226);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        (MaximizeBox, MinimizeBox, StartPosition) = (false, false, FormStartPosition.CenterScreen);
        Text = "ThriftyPiggy Setup";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        (heading.Text, text.Text, yes.Text, no.Text) = (question, details, uninstall ? "Remove" : "Install", "Cancel");
        Controls.AddRange([new PictureBox { Image = Icon!.ToBitmap(), SizeMode = PictureBoxSizeMode.Zoom, Bounds = new(24, 22, 48, 48) }, heading, text, bar, yes, no]);
        (AcceptButton, CancelButton) = (yes, no);
        ResumeLayout();
        no.Click += (_, _) => Close();
        yes.Click += async (_, _) =>
        {
            (yes.Visible, no.Enabled, ControlBox, bar.Visible) = (false, false, false, true);
            (heading.Text, text.Text) = (uninstall ? "Removing ThriftyPiggy" : "Installing ThriftyPiggy", uninstall ? "Your AI apps get their own settings back." : "This takes a few seconds.");
            try
            {
                await Task.Run(work);
                Code = 0;
                if (done is null) { Close(); return; } // the app has opened its own window by now
                (heading.Text, text.Text) = ("ThriftyPiggy was removed", done);
            }
            catch (Exception error) { (Code, heading.Text, text.Text) = (2, uninstall ? "ThriftyPiggy was not removed" : "ThriftyPiggy was not installed", error.Message); }
            (bar.Visible, no.Enabled, ControlBox, no.Text) = (false, true, true, "Close");
            no.Focus();
        };
        // A closed window must not cut the work off halfway.
        FormClosing += (_, closing) => closing.Cancel = bar.Visible && Code != 0 && closing.CloseReason == CloseReason.UserClosing;
    }
}
