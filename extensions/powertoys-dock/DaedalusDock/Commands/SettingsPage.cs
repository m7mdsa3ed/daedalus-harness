using Microsoft.CommandPalette.Extensions;
using Microsoft.CommandPalette.Extensions.Toolkit;
using Windows.Foundation;

namespace DaedalusDock;

/// <summary>
/// Settings the host draws for us.
///
/// The toolkit's Settings collection becomes an Adaptive Card form, so there is
/// no UI code here. This is an ICommandSettings (CommandSettings) rather than a
/// ContentPage on purpose: the provider's Settings property is what the Command
/// Palette's own extension settings surface reads, so the page has to be that
/// type to appear there at all.
///
/// The token field starts empty on purpose. A saved token is never read back into
/// a text box, so opening settings does not put the credential on screen; leaving
/// it blank keeps the stored one.
/// </summary>
internal sealed partial class SettingsPage : CommandSettings
{
    private readonly DaedalusSettingsStore _store;
    private readonly Settings _settings = new();

    public SettingsPage(DaedalusSettingsStore store)
    {
        _store = store;

        _settings.Add(new TextSetting("serverUrl", store.ServerUrl)
        {
            Label = "Server URL",
            Description = "Where the Daedalus harness listens, e.g. http://192.168.1.20:4001",
        });

        _settings.Add(new TextSetting("token", string.Empty)
        {
            Label = "Bearer token",
            Description = "Printed by the dev server, or copied from the app. Blank keeps the saved one.",
        });

        _settings.SettingsChanged += OnSettingsChanged;
    }

    public override IContent[] GetContent() => _settings.ToContent();

    private void OnSettingsChanged(object sender, Settings args)
    {
        string url = _settings.TryGetSetting<string>("serverUrl", out string? typedUrl) && typedUrl is not null
            ? typedUrl
            : _store.ServerUrl;
        string token = _settings.TryGetSetting<string>("token", out string? typedToken) && typedToken is not null
            ? typedToken
            : string.Empty;
        _store.Save(url, token);
    }
}
