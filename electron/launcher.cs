using System;
using System.Diagnostics;
using System.IO;
using System.Text;

/// <summary>
/// Tiny launcher for the Roll &amp; Craft Electron app.
/// Chromium's sandbox crashes at startup (0x80000003) on some Windows setups,
/// so the runtime must start with ELECTRON_DISABLE_SANDBOX=1. That variable has
/// to be set before Electron starts, which is why this wrapper exists.
/// </summary>
class Program
{
    static void Main(string[] args)
    {
        try
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            string exe = Path.Combine(dir, "Roll and Craft Runtime.exe");

            var psi = new ProcessStartInfo();
            psi.FileName = exe;
            psi.WorkingDirectory = dir;
            psi.UseShellExecute = false;

            // Also clear the variable some launchers/IDEs set globally.
            try { psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE"); } catch { }
            psi.EnvironmentVariables["ELECTRON_DISABLE_SANDBOX"] = "1";

            if (args != null && args.Length > 0)
            {
                var sb = new StringBuilder();
                foreach (string a in args)
                {
                    if (sb.Length > 0) sb.Append(" ");
                    sb.Append("\"").Append(a.Replace("\"", "\\\"")).Append("\"");
                }
                psi.Arguments = sb.ToString();
            }

            Process.Start(psi);
        }
        catch
        {
            // No console to report to; failing silently is still better than a modal.
        }
    }
}
