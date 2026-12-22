// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Diagnostics;

namespace PwshCommander.Bridge;

/// <summary>
/// Finds byte patterns in a file for the viewer's hex mode (#165): the next match at or after an offset, or the last
/// one before it, streaming the file in windows (1 MiB, overlapping by the longest pattern's length − 1) and stopping
/// after a time budget. Several patterns at once (text as Windows-1252 and UTF-16LE); the nearest match wins.
/// Ignoring case folds A–Z and the Latin-1 capitals À–Þ (not ×) in both the patterns and the data, which serves both
/// encodings for Western text.
/// </summary>
internal static class ByteFind
{
    public const int MaxPattern = 256;
    public const int MaxPatterns = 4;
    /// <summary>The window read at a time (tests make it small to cross boundaries).</summary>
    internal static int Window = 1 << 20;
    public static readonly TimeSpan Budget = TimeSpan.FromSeconds(10);

    /// <summary>
    /// The match's offset (none: not found) and which pattern matched; <c>Stopped</c> when the budget ran out,
    /// <c>Reached</c> where a search continuing in the same direction starts (every match starting between there and
    /// <c>from</c> was ruled out).
    /// </summary>
    public readonly record struct Result(long? Offset, int Index, bool Stopped, long Reached);

    private static readonly byte[] FoldTable = BuildFold();

    private static byte[] BuildFold()
    {
        var t = new byte[256];
        for (var i = 0; i < 256; i++) t[i] = (byte)i;
        for (var i = 'A'; i <= 'Z'; i++) t[i] = (byte)(i + 32);
        for (var i = 0xC0; i <= 0xDE; i++) if (i != 0xD7) t[i] = (byte)(i + 32);
        return t;
    }

    public static byte[] Fold(byte[] b)
    {
        var r = new byte[b.Length];
        for (var i = 0; i < b.Length; i++) r[i] = FoldTable[b[i]];
        return r;
    }

    private static void FoldInPlace(Span<byte> b)
    {
        for (var i = 0; i < b.Length; i++) b[i] = FoldTable[b[i]];
    }

    /// <summary>
    /// Searches <paramref name="s"/> (at its start; <paramref name="length"/> bytes): forward, the first match
    /// starting at or after <paramref name="from"/>; backward, the last match starting before it.
    /// </summary>
    public static Result Search(Stream s, long length, byte[][] patterns, bool ignoreCase, long from, bool back, TimeSpan budget, CancellationToken ct = default)
    {
        if (patterns.Length is 0 or > MaxPatterns || patterns.Any(p => p.Length is 0 or > MaxPattern))
            throw new ArgumentException($"1 to {MaxPatterns} patterns of 1 to {MaxPattern} bytes");
        var pats = ignoreCase ? patterns.Select(Fold).ToArray() : patterns;
        from = Math.Clamp(from, 0, length);
        var clock = Stopwatch.StartNew();
        if (!back) return Scan(s, pats, ignoreCase, from, length, null, clock, budget, ct);
        if (s.CanSeek) return Backward(s, pats, ignoreCase, from, length, clock, budget, ct);
        // A stream that cannot seek (a zip entry): read it from the start up to `from`, keeping the last match.
        var longest = pats.Max(p => p.Length);
        return Scan(s, pats, ignoreCase, 0, Math.Min(length, from + longest - 1), from, clock, budget, ct);
    }

    /// <summary>
    /// Reads [start, end) forward. Without <paramref name="lastBefore"/>: returns the first match. With it: the last
    /// match starting before it (a backward search on a stream that cannot seek).
    /// </summary>
    private static Result Scan(Stream s, byte[][] pats, bool fold, long start, long end, long? lastBefore, Stopwatch clock, TimeSpan budget, CancellationToken ct)
    {
        var longest = pats.Max(p => p.Length);
        var carry = longest - 1;
        if (s.CanSeek) s.Seek(start, SeekOrigin.Begin);
        else
        {
            // Skip to start, minding the budget.
            var scratch = new byte[Math.Min(Window, 1 << 20)];
            long skipped = 0;
            while (skipped < start)
            {
                ct.ThrowIfCancellationRequested();
                if (clock.Elapsed > budget) return new Result(null, 0, true, skipped);
                var n = s.Read(scratch, 0, (int)Math.Min(scratch.Length, start - skipped));
                if (n == 0) return new Result(null, 0, false, skipped);
                skipped += n;
            }
        }
        var buf = new byte[Window + carry];
        long bufStart = start;
        var kept = 0;
        long? last = null;
        var lastIndex = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var want = (int)Math.Min(Window, end - (bufStart + kept));
            var n = want <= 0 ? 0 : s.ReadAtLeast(buf.AsSpan(kept, want), want, throwOnEndOfStream: false);
            var total = kept + n;
            var reached = bufStart + total;
            var final = n == 0 || reached >= end;
            var data = buf.AsSpan(0, total);
            if (fold) FoldInPlace(data[kept..]);
            long? best = null;
            var bestIndex = 0;
            for (var k = 0; k < pats.Length; k++)
            {
                var p = pats[k];
                if (lastBefore is { } limit)
                {
                    // Matches starting before the limit only.
                    var upto = (int)Math.Clamp(limit - bufStart + p.Length - 1, 0, total);
                    var i = data[..upto].LastIndexOf(p);
                    if (i >= 0 && (last is null || bufStart + i > last)) (last, lastIndex) = (bufStart + i, k);
                }
                else
                {
                    var i = data.IndexOf(p);
                    if (i >= 0 && (best is null || bufStart + i < best)) (best, bestIndex) = (bufStart + i, k);
                }
            }
            // The nearest match over all patterns, once no longer pattern can still start before it: one starting
            // in the window's last longest − 1 bytes waits for the next window (they are carried over).
            if (best is { } b && (final || b <= reached - longest)) return new Result(b, bestIndex, false, b);
            if (final) return new Result(last, lastIndex, false, reached);
            // Out of time: a backward scan's last match so far may not be the last before the limit, so none.
            // Reached is where a search on starts: matches starting in the carried tail are not decided yet.
            if (clock.Elapsed > budget) return new Result(null, 0, true, Math.Max(start, reached - (longest - 1)));
            var keep = Math.Min(carry, total);
            data[(total - keep)..].CopyTo(buf);
            bufStart += total - keep;
            kept = keep;
        }
    }

    /// <summary>The last match starting before <paramref name="from"/>, reading windows backward (seekable streams).</summary>
    private static Result Backward(Stream s, byte[][] pats, bool fold, long from, long length, Stopwatch clock, TimeSpan budget, CancellationToken ct)
    {
        var longest = pats.Max(p => p.Length);
        var windowEnd = Math.Min(length, from + longest - 1);
        var buf = new byte[Window + longest - 1];
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var windowStart = Math.Max(0, windowEnd - buf.Length);
            var count = (int)(windowEnd - windowStart);
            s.Seek(windowStart, SeekOrigin.Begin);
            var n = s.ReadAtLeast(buf.AsSpan(0, count), count, throwOnEndOfStream: false);
            var data = buf.AsSpan(0, n);
            if (fold) FoldInPlace(data);
            long? best = null;
            var bestIndex = 0;
            for (var k = 0; k < pats.Length; k++)
            {
                var p = pats[k];
                var upto = (int)Math.Clamp(from - windowStart + p.Length - 1, 0, n);
                var i = data[..upto].LastIndexOf(p);
                if (i >= 0 && (best is null || windowStart + i > best)) (best, bestIndex) = (windowStart + i, k);
            }
            // A match in a later window always starts after one in an earlier window, so the first window with a
            // match has the last one (windows overlap by longest − 1, so none is cut).
            if (best is { } b) return new Result(b, bestIndex, false, b);
            if (windowStart == 0) return new Result(null, 0, false, 0);
            if (clock.Elapsed > budget) return new Result(null, 0, true, windowStart);
            // The next window overlaps this one by longest − 1 bytes, so a match across the edge is seen.
            windowEnd = windowStart + longest - 1;
        }
    }
}
