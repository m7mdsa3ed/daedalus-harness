using System;
using System.IO;
using System.Text.Json;

namespace DaedalusDock;

/// <summary>
/// The server address and bearer token, in one file under the user's local app
/// data. The token is a credential: the file is never put in the extension's
/// package, never logged, and never shown back in the settings page.
///
/// The toolkit's settings collection is process memory, and a dock band outlives a
/// single host session, so the value that has to survive is written here.
/// </summary>
internal sealed class DaedalusSettingsStore
{
    private static readonly string Directory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Daedalus");

    private static readonly string FilePath = Path.Combine(Directory, "powertoys-dock.json");

    /// <summary>pnpm dev serves here; the deployed harness listens on 4001.</summary>
    public const string DefaultServerUrl = "http://127.0.0.1:4001";

    public string ServerUrl { get; private set; } = DefaultServerUrl;
    public string Token { get; private set; } = string.Empty;

    /// <summary>Raised after a save, so the poller re-reads at once.</summary>
    public event EventHandler? Changed;

    public static DaedalusSettingsStore Load()
    {
        DaedalusSettingsStore store = new();
        try
        {
            if (!File.Exists(FilePath)) return store;
            SavedSettings? saved = JsonSerializer.Deserialize<SavedSettings>(File.ReadAllText(FilePath));
            if (saved is null) return store;
            if (!string.IsNullOrWhiteSpace(saved.ServerUrl)) store.ServerUrl = saved.ServerUrl;
            if (!string.IsNullOrWhiteSpace(saved.Token)) store.Token = saved.Token;
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            // A corrupt or unreadable file must not take the extension down: the
            // band simply says the server is not configured yet.
        }
        return store;
    }

    /// <summary>An empty token keeps the stored one, so it need not be retyped to change a URL.</summary>
    public void Save(string? serverUrl, string? token)
    {
        ServerUrl = string.IsNullOrWhiteSpace(serverUrl) ? ServerUrl : serverUrl.Trim();
        if (!string.IsNullOrWhiteSpace(token)) Token = token.Trim();
        Persist();
        Changed?.Invoke(this, EventArgs.Empty);
    }

    private void Persist()
    {
        try
        {
            System.IO.Directory.CreateDirectory(Directory);
            File.WriteAllText(
                FilePath,
                JsonSerializer.Serialize(new SavedSettings { ServerUrl = ServerUrl, Token = Token }));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Nothing to recover: the in-memory value still drives this session,
            // and the next save tries again.
        }
    }

    private sealed class SavedSettings
    {
        public string? ServerUrl { get; set; }
        public string? Token { get; set; }
    }
}
