// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Runtime.ExceptionServices;

namespace PwshCommander.Sftp.Ssh;

/// <summary>
/// What an upload reads from: <paramref name="length"/> bytes of a stream. A stop and an error of the stream end it early,
/// as if the file ended there, and <see cref="Check"/> throws them afterwards: SSH.NET closes the remote file only when
/// its upload runs to the end. <paramref name="progress"/> runs on the reading thread with what the server confirmed.
/// </summary>
internal sealed class UploadSource(Stream source, long length, Action<long> progress, CancellationToken ct) : Stream
{
    long taken;
    long confirmed;
    ExceptionDispatchInfo? fault;

    /// <summary>The bytes the server has written; from any thread, in any order.</summary>
    public void Confirm(long total)
    {
        long before;
        while ((before = Interlocked.Read(ref confirmed)) < total && Interlocked.CompareExchange(ref confirmed, total, before) != before) { }
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        if (ct.IsCancellationRequested || fault != null) return 0;
        try
        {
            // Full blocks: each becomes one request.
            var want = (int)Math.Min(count, length - taken);
            var n = source.ReadAtLeast(buffer.AsSpan(offset, want), want, throwOnEndOfStream: false);
            taken += n;
            progress(Interlocked.Read(ref confirmed));
            return n;
        }
        catch (Exception e)
        {
            fault = ExceptionDispatchInfo.Capture(e);
            return 0;
        }
    }

    /// <summary>Throws when not every byte was read.</summary>
    public void Check()
    {
        fault?.Throw();
        ct.ThrowIfCancellationRequested();
        if (taken < length) throw new EndOfStreamException("The source ended before its stated length.");
    }

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => length;
    public override long Position { get => taken; set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}
