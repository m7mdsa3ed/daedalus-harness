using System;

namespace DaedalusDock;

internal static class HarnessUrl
{
    /// <summary>The harness's deployed port (DAEDALUS_PORT). A bare host gets it.</summary>
    public const string DefaultPort = "4001";

    /// <summary>
    /// Reads what a person typed as a server address into the origin the API
    /// lives under: a bare host:4001 gets http://, a trailing slash and any path
    /// are dropped, and anything that is not http(s) is refused rather than
    /// handed to HttpClient (which would happily try ftp://).
    /// </summary>
    public static bool TryOrigin(string? typed, out string origin)
    {
        origin = string.Empty;
        if (string.IsNullOrWhiteSpace(typed)) return false;

        string raw = typed.Trim().TrimEnd('/');
        // A bare host is the common case (an IP on the LAN or a tailnet), and it
        // means the harness's own port; a scheme typed out keeps its own port so a
        // harness behind a proxy still works.
        bool bare = !raw.Contains("://", StringComparison.Ordinal);
        if (bare) raw = "http://" + raw;

        if (!Uri.TryCreate(raw, UriKind.Absolute, out Uri? uri)) return false;
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return false;
        if (bare && uri.Port == 80) uri = new UriBuilder(uri) { Port = int.Parse(DefaultPort) }.Uri;

        origin = uri.GetLeftPart(UriPartial.Authority);
        return true;
    }
}
