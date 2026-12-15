using Microsoft.CommandPalette.Extensions;
using Microsoft.CommandPalette.Extensions.Toolkit;
using System.Diagnostics;

namespace DaedalusDock;

/// <summary>
/// Opens the harness itself in the browser, reading the address at click time
/// rather than capturing it at construction: a band item built once outlives any
/// number of settings changes.
///
/// This is deliberately a plain command and not a flyout. A band whose click
/// depends on the host re-activating the extension is the shape issue #50367
/// reports breaking, and opening a URL needs nothing from the host.
/// </summary>
internal sealed partial class OpenHarnessCommand : InvokableCommand
{
    private readonly DaedalusSettingsStore _store;

    public OpenHarnessCommand(DaedalusSettingsStore store)
    {
        _store = store;
        Name = "Open Daedalus";
        Id = "com.daedalus.harness.dock.open";
        Icon = new IconInfo("\uE8A7");
    }

    public override CommandResult Invoke()
    {
        if (!HarnessUrl.TryOrigin(_store.ServerUrl, out string origin))
            return CommandResult.ShowToast("Set the Daedalus server URL first");

        Process.Start(new ProcessStartInfo(origin) { UseShellExecute = true });
        return CommandResult.Dismiss();
    }
}
