using Microsoft.CommandPalette.Extensions;
using Microsoft.CommandPalette.Extensions.Toolkit;
using System;
using System.Threading;
using System.Threading.Tasks;

namespace DaedalusDock;

/// <summary>
/// One band, one item, two numbers.
///
/// The band is a WrappedDockItem holding a single ListItem; its Title is the
/// extension's name and its Subtitle is the reading, for example
/// "2 running - 1 waiting". The item is mutated in place on a timer rather than
/// rebuilt, because a band is registered once and a refreshed list is not
/// guaranteed to be re-pulled (microsoft/PowerToys#50367). Mutating the live item
/// is the pattern the built-in Time and Date band uses for its clock.
/// </summary>
public partial class DaedalusCommandsProvider : CommandProvider, IDisposable
{
    private const string BandId = "com.daedalus.harness.dock.band";
    private static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(3);

    private readonly DaedalusSettingsStore _store;
    private readonly HarnessClient _client = new();
    private readonly ListItem _bandItem;
    private readonly WrappedDockItem _band;
    private readonly ICommandItem _settingsItem;
    private readonly SettingsPage _settingsPage;
    private Timer? _timer;
    private int _polling;
    private bool _disposed;

    public DaedalusCommandsProvider()
    {
        DisplayName = "Daedalus";
        Id = "com.daedalus.harness.dock";

        _store = DaedalusSettingsStore.Load();

        _bandItem = new ListItem(new OpenHarnessCommand(_store))
        {
            Title = "Daedalus",
            Subtitle = "Reading...",
            Icon = new IconInfo("\uE945"),
        };

        _band = new WrappedDockItem([_bandItem], BandId, "Daedalus");

        // Two doors to the same page: the Command Palette's own settings surface
        // reads Provider.Settings, and a home row is how the extension's settings
        // are reached from its own command list.
        _settingsPage = new SettingsPage(_store);
        Settings = _settingsPage;

        _settingsItem = new ListItem(_settingsPage)
        {
            Title = "Daedalus settings",
            Subtitle = "Server URL and bearer token",
            Icon = new IconInfo("\uE713"),
        };

        // A token typed into settings is a reason to read the server again now,
        // not on the next tick.
        _store.Changed += OnSettingsChanged;
        StartPolling();
    }

    public override ICommandItem[] TopLevelCommands() => [_settingsItem];

    /// <summary>
    /// The Dock asks for its bands once, at registration. Anything dynamic has to
    /// live inside the item this returns.
    /// </summary>
    public override ICommandItem[]? GetDockBands() => new ICommandItem[] { _band };

    private void StartPolling() =>
        _timer = new Timer(_ => _ = PollAsync(), null, TimeSpan.Zero, PollInterval);

    private async Task PollAsync()
    {
        // A slow read must not stack: one poll in flight, ever.
        if (Interlocked.Exchange(ref _polling, 1) == 1) return;
        try
        {
            HarnessReading reading = await _client.ReadAsync(_store.ServerUrl, _store.Token);
            Apply(reading);
        }
        catch (Exception)
        {
            // ReadAsync answers failures as a reading; this is the floor so a
            // timer callback can never take the extension down.
            Apply(HarnessReading.Failed("Daedalus unreachable"));
        }
        finally
        {
            Interlocked.Exchange(ref _polling, 0);
        }
    }

    private void Apply(HarnessReading reading)
    {
        // The host draws the item on property change, so a no-op write is still a
        // repaint every 3s. Say it only when it says something new.
        string subtitle = reading.Error is null
            ? reading.Running + " running - " + reading.Waiting + " waiting"
            : reading.Error;

        if (_bandItem.Subtitle != subtitle) _bandItem.Subtitle = subtitle;
    }

    private void OnSettingsChanged(object? sender, EventArgs e) => _ = PollAsync();

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _store.Changed -= OnSettingsChanged;
        _timer?.Dispose();
        _timer = null;
        _client.Dispose();
    }
}
