using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace DaedalusDock;

/// <summary>The two numbers the band shows, or why it has none.</summary>
internal sealed record HarnessReading(int Running, int Waiting, string? Error)
{
    public static HarnessReading Failed(string error) => new(0, 0, error);
}

/// <summary>A server answer we want to report in words rather than unwrap.</summary>
internal sealed class HarnessException : Exception
{
    public HarnessException(string message) : base(message) { }
}

/// <summary>
/// The two reads the band needs, and nothing else.
///
/// GET /api/sessions answers the whole list, and each row already carries
/// promptActive and backgroundActive: the row is built through the same
/// readThreadStatus the events socket publishes, so these are not a second guess
/// at what is running.
///
/// GET /api/pending answers the cross-thread inbox: every permission or question
/// a live agent is blocked on. That is "needs me" by definition.
///
/// Both are behind the server's bearer token, so both carry it.
/// </summary>
internal sealed class HarnessClient : IDisposable
{
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(5) };

    public async Task<HarnessReading> ReadAsync(string? serverUrl, string? token)
    {
        try
        {
            return await ReadOnceAsync(serverUrl, token, CancellationToken.None);
        }
        catch (HttpRequestException)
        {
            return HarnessReading.Failed("Daedalus server unreachable");
        }
        catch (TaskCanceledException)
        {
            return HarnessReading.Failed("Daedalus server timed out");
        }
        catch (JsonException)
        {
            return HarnessReading.Failed("Daedalus sent something else");
        }
        catch (HarnessException ex)
        {
            return HarnessReading.Failed(ex.Message);
        }
    }

    private async Task<HarnessReading> ReadOnceAsync(string? serverUrl, string? token, CancellationToken ct)
    {
        if (!HarnessUrl.TryOrigin(serverUrl, out string origin))
            return HarnessReading.Failed("Set the Daedalus server URL");
        if (string.IsNullOrWhiteSpace(token))
            return HarnessReading.Failed("Set the Daedalus bearer token");

        Task<JsonDocument> sessions = GetAsync(new Uri(origin + "/api/sessions"), token, ct);
        Task<JsonDocument> pending = GetAsync(new Uri(origin + "/api/pending"), token, ct);

        try
        {
            await Task.WhenAll(sessions, pending);
        }
        catch
        {
            // One document may have parsed; neither is worth keeping.
            foreach (Task<JsonDocument> t in new[] { sessions, pending })
                if (t.Status == TaskStatus.RanToCompletion) t.Result.Dispose();
            throw;
        }

        using JsonDocument s = await sessions;
        using JsonDocument p = await pending;

        int running = 0;
        if (s.RootElement.ValueKind == JsonValueKind.Array)
        {
            foreach (JsonElement row in s.RootElement.EnumerateArray())
                if (Flag(row, "promptActive") || Flag(row, "backgroundActive")) running++;
        }

        int waiting = p.RootElement.ValueKind == JsonValueKind.Array ? p.RootElement.GetArrayLength() : 0;
        return new HarnessReading(running, waiting, null);
    }

    /// <summary>A row read off a server old enough not to carry the field is not running.</summary>
    private static bool Flag(JsonElement row, string name) =>
        row.ValueKind == JsonValueKind.Object
        && row.TryGetProperty(name, out JsonElement value)
        && value.ValueKind == JsonValueKind.True;

    private async Task<JsonDocument> GetAsync(Uri uri, string token, CancellationToken ct)
    {
        using HttpRequestMessage request = new(HttpMethod.Get, uri);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);

        using HttpResponseMessage response = await _http.SendAsync(
            request, HttpCompletionOption.ResponseHeadersRead, ct);

        if (!response.IsSuccessStatusCode)
        {
            // The token is the one failure worth naming: it is the one a person
            // fixes in the settings page this extension ships.
            string message = response.StatusCode == HttpStatusCode.Unauthorized
                ? "Bearer token rejected"
                : "Daedalus said " + (int)response.StatusCode;
            throw new HarnessException(message);
        }

        await using Stream body = await response.Content.ReadAsStreamAsync(ct);
        return await JsonDocument.ParseAsync(body, cancellationToken: ct);
    }

    public void Dispose() => _http.Dispose();
}
