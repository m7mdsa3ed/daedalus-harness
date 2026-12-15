using Microsoft.CommandPalette.Extensions;
using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace DaedalusDock;

/// <summary>
/// The entry point the host instantiates over COM. The GUID here is the CLSID
/// Package.appxmanifest registers in two places, the com:Class and the
/// uap3:Activation CreateInstance. Change it in both files together or the host
/// instantiates nothing.
/// </summary>
[Guid("6b2f3c14-9d7e-4a51-8c0e-2f1f0a5d3b77")]
public sealed partial class DaedalusExtension : IExtension, IDisposable
{
    private readonly ManualResetEvent _extensionDisposedEvent;
    private readonly DaedalusCommandsProvider _provider = new();

    public DaedalusExtension(ManualResetEvent extensionDisposedEvent)
    {
        _extensionDisposedEvent = extensionDisposedEvent;
    }

    public object? GetProvider(ProviderType providerType) => providerType switch
    {
        ProviderType.Commands => _provider,
        _ => null,
    };

    public void Dispose()
    {
        _provider.Dispose();
        _extensionDisposedEvent.Set();
    }
}
