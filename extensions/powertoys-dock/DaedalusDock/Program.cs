using Microsoft.CommandPalette.Extensions;
using Shmuelie.WinRTServer;
using Shmuelie.WinRTServer.CsWinRT;
using System;
using System.Threading;

namespace DaedalusDock;

public class Program
{
    // The host launches "DaedalusDock.exe -RegisterProcessAsComServer" from the
    // ComServer entry in Package.appxmanifest. One instance is created and handed
    // back for every request, so the poll timer lives as long as the host does.
    [MTAThread]
    public static void Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "-RegisterProcessAsComServer")
        {
            global::Shmuelie.WinRTServer.ComServer server = new();
            ManualResetEvent extensionDisposedEvent = new(false);

            DaedalusExtension extensionInstance = new(extensionDisposedEvent);
            server.RegisterClass(() => extensionInstance);
            server.Start();

            // The extension sets this when the host disposes it; that is the
            // signal to stop serving and exit.
            extensionDisposedEvent.WaitOne();
            server.Stop();
            server.UnsafeDispose();
        }
        else
        {
            Console.WriteLine("Not being launched as a Command Palette extension... exiting.");
        }
    }
}
