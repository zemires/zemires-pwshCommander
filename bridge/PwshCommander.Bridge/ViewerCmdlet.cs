// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;
using System.Text;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>
/// Show-PcViewer (#41, API 1.7): text in the F3 viewer, or a file as F3 shows it. Returns at once.
/// <code>
/// Show-PcViewer -Text &lt;string[]&gt; [-Title] [-Language] [-Window]   # git diff | Show-PcViewer -Language diff
/// Show-PcViewer -LiteralPath &lt;path&gt; [-Window]
/// </code>
/// Text from the pipeline is joined with line ends (native commands give one string per line). A text view has no file:
/// no refresh, no hex view, no previous/next file; find works. Over 4 MB of text is cut, with a note at the end.
/// </summary>
[Cmdlet(VerbsCommon.Show, "PcViewer", DefaultParameterSetName = "Text")]
public sealed class ShowViewerCmdlet : PSCmdlet
{
    /// <summary>Characters of text sent at most.</summary>
    public const int MaxText = 4 * 1024 * 1024;

    static readonly Regex LanguageId = new("^[A-Za-z0-9+#_-]{1,24}$", RegexOptions.CultureInvariant);

    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ParameterSetName = "Text")]
    [AllowEmptyString, AllowEmptyCollection, AllowNull]
    public string?[]? Text { get; set; }

    [Parameter(Mandatory = true, ParameterSetName = "Path", ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName")]
    public string LiteralPath { get; set; } = "";

    /// <summary>The viewer's title (a text view); its extension picks the highlighting when -Language is not given.</summary>
    [Parameter(ParameterSetName = "Text")]
    public string Title { get; set; } = "";

    /// <summary>A language or file extension for highlighting: diff, json, ps1, md, csv, text (none)…</summary>
    [Parameter(ParameterSetName = "Text")]
    public string? Language { get; set; }

    /// <summary>Opens a viewer window of its own instead of the viewer dialog.</summary>
    [Parameter]
    public SwitchParameter Window { get; set; }

    readonly StringBuilder _text = new();
    bool _first = true;
    bool _cut;

    protected override void BeginProcessing()
    {
        // Listing runspaces load the plugins too: there it would open a viewer per runspace.
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool")))
            ThrowTerminatingError(new ErrorRecord(new InvalidOperationException(
                "Show-PcViewer is not available in listing runspaces (a plugin's top level, a column or a drive): call it from a command."),
                "PcViewerInPool", ErrorCategory.InvalidOperation, null));
        if (Language is { Length: > 0 } && !LanguageId.IsMatch(Language))
            ThrowTerminatingError(new ErrorRecord(new ArgumentException($"Show-PcViewer: -Language '{Language}' is not a language id or file extension (diff, json, ps1, md…)."),
                "PcViewerLanguage", ErrorCategory.InvalidArgument, Language));
    }

    protected override void ProcessRecord()
    {
        if (ParameterSetName == "Path")
        {
            ViewPath();
            return;
        }
        foreach (var line in Text ?? [])
        {
            if (_cut) return;
            if (!_first) _text.Append('\n');
            _first = false;
            _text.Append(line ?? "");
            if (_text.Length > MaxText)
            {
                _text.Length = MaxText;
                _cut = true;
            }
        }
    }

    protected override void EndProcessing()
    {
        if (ParameterSetName != "Text") return;
        var text = _text.ToString().Replace("\r\n", "\n");
        if (_cut) text += $"\n\n… cut at {MaxText / (1024 * 1024)} MB of text.";
        Engine.Send(new
        {
            t = "view",
            text,
            title = string.IsNullOrWhiteSpace(Title) ? "Text" : Title,
            language = string.IsNullOrEmpty(Language) ? null : Language.ToLowerInvariant(),
            truncated = _cut,
            window = Window.IsPresent,
        });
    }

    /// <summary>A file as F3 views it: a path on disk, a zip entry's virtual path, or another provider's item.</summary>
    void ViewPath()
    {
        string path, provider;
        long size = 0;
        var plain = Paths.Plain(GetUnresolvedProviderPathFromPSPath(LiteralPath));
        if (ArchivePath.IsInside(plain))
        {
            path = plain;
            provider = "Archive";
        }
        else
        {
            // A literal path: brackets in a name are not wildcards.
            var literal = WildcardPattern.Escape(LiteralPath);
            var resolved = SessionState.Path.GetResolvedPSPathFromPSPath(literal);
            if (resolved.Count != 1)
                throw new ArgumentException($"Show-PcViewer: '{LiteralPath}' names {resolved.Count} items, not one.");
            provider = resolved[0].Provider.Name;
            if (provider == "FileSystem")
            {
                path = Paths.Plain(resolved[0].ProviderPath);
                if (Directory.Exists(path))
                    throw new ArgumentException($"Show-PcViewer: '{path}' is a folder, not a file.");
                size = new FileInfo(path).Length;
            }
            // Another provider's item as a panel names it: through its drive (HKCU:\…, Proc:\…).
            else path = Paths.Plain(resolved[0].Path);
        }
        Engine.Send(new { t = "view", path, provider, size, window = Window.IsPresent });
    }
}
