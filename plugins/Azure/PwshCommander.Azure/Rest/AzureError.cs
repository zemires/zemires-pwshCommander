// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace PwshCommander.Azure.Rest;

/// <summary>A request Azure refused or that did not reach it. The message is for the user: the Azure error code
/// (or the status), Azure's message, and for a missing role what to assign. It never holds a URL query, a token
/// or a key. <see cref="Status"/> is 0 when there was no answer (timeout, connection failure).</summary>
public sealed class AzureRequestException : Exception
{
    public const string RoleHint = " Needs the role Storage Blob Data Reader (or Contributor) on the account or container.";

    static readonly Regex UrlWithQuery = new(@"(https?://[^\s?""'<>]*)\?[^\s""'<>]*", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    // Parts of a connection string or a bare SAS, wherever they turn up.
    static readonly Regex Secrets = new(@"\b(AccountKey|SharedAccessSignature|sig)=[^\s;&""'<>]*", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    public AzureRequestException(int status, string? code, string message) : base(message)
    {
        Status = status;
        Code = code;
    }

    public int Status { get; }

    /// <summary>The Azure error code (<c>BlobNotFound</c>, <c>AuthorizationPermissionMismatch</c>…), if any.</summary>
    public string? Code { get; }

    /// <summary>The URL without its query (a SAS token or signature may be in it); use it for any URL in a message.</summary>
    public static string WithoutQuery(Uri uri) => uri.GetLeftPart(UriPartial.Path);

    /// <summary>Text with the query of every URL in it removed, and account keys and signatures masked.</summary>
    public static string Sanitize(string text) => Secrets.Replace(UrlWithQuery.Replace(text, "$1"), "$1=…");

    /// <summary>Reads the error body of a failed response (and disposes the response). With a credential of a
    /// connection its hint is added instead of the role an Entra user needs.</summary>
    internal static AzureRequestException From(HttpResponseMessage response, string method, Uri uri, CancellationToken ct,
        Auth.StorageCredential? credential = null)
    {
        using (response)
        {
            var status = (int)response.StatusCode;
            string? code = null, message = null;
            if (response.Headers.TryGetValues("x-ms-error-code", out var values)) code = values.FirstOrDefault();
            try
            {
                var body = response.Content.ReadAsStringAsync(ct).GetAwaiter().GetResult().Trim();
                if (body.StartsWith('<')) ParseXml(body, ref code, ref message);
                else if (body.StartsWith('{')) ParseJson(body, ref code, ref message);
            }
            catch (Exception ex) when (ex is not OperationCanceledException) { }
            message = FirstLine(message);
            if (string.IsNullOrEmpty(message))
                message = $"{response.ReasonPhrase ?? "request failed"} ({method} {WithoutQuery(uri)})";
            var text = $"{(string.IsNullOrEmpty(code) ? status.ToString() : code)}: {Sanitize(message)}";
            if (credential != null) text += credential.Hint(status, code);
            else if (status == 403 && string.Equals(code, "AuthorizationPermissionMismatch", StringComparison.OrdinalIgnoreCase))
                text += RoleHint;
            return new AzureRequestException(status, string.IsNullOrEmpty(code) ? null : code, text);
        }
    }

    static string? FirstLine(string? s)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        var i = s.IndexOfAny(['\r', '\n']);
        return (i < 0 ? s : s[..i]).Trim();
    }

    static void ParseXml(string body, ref string? code, ref string? message)
    {
        var root = XDocument.Parse(body).Root;
        code ??= root?.Element("Code")?.Value;
        message = root?.Element("Message")?.Value;
    }

    static void ParseJson(string body, ref string? code, ref string? message)
    {
        using var doc = JsonDocument.Parse(body);
        if (!doc.RootElement.TryGetProperty("error", out var error) || error.ValueKind != JsonValueKind.Object) return;
        if (error.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String) code ??= c.GetString();
        if (error.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String) message = m.GetString();
    }
}
