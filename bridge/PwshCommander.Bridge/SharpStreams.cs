// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using SharpCompress.Compressors;
using SharpCompress.Compressors.BZip2;
using SharpCompress.Compressors.Xz;
using SharpCompress.Compressors.ZStandard;

namespace PwshCommander.Bridge;

/// <summary>
/// SharpCompress' compression streams. Its types appear only here and in SharpReaders.cs (and the 7z writer), so
/// SharpCompress.dll loads when a format needs it, never at the start.
/// </summary>
internal static class SharpStreams
{
    public static Stream ReadBz2(Stream source) =>
        BZip2Stream.Create(source, CompressionMode.Decompress, decompressConcatenated: true, leaveOpen: false);

    public static Stream WriteBz2(Stream target) =>
        BZip2Stream.Create(target, CompressionMode.Compress, decompressConcatenated: false, leaveOpen: true);

    public static Stream ReadZst(Stream source) => new DecompressionStream(source, leaveOpen: false);

    public static Stream WriteZst(Stream target) => new CompressionStream(target, level: 3, leaveOpen: true);

    public static Stream ReadXz(Stream source) => new XzStreams(source);

    /// <summary>
    /// All streams of an xz file. XZStream ends silently after the first one, but files made by parallel xz tools or
    /// joined with cat have several, with zero padding between them.
    /// </summary>
    private sealed class XzStreams(Stream source) : Stream
    {
        private XZStream? _xz = new(source);

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (count == 0) return 0;
            while (_xz is not null)
            {
                var n = _xz.Read(buffer, offset, count);
                if (n > 0) return n;
                _xz = Next() ? new XZStream(source) : null;
            }
            return 0;
        }

        private bool Next()
        {
            int b;
            while ((b = source.ReadByte()) == 0) { }
            if (b < 0) return false;
            source.Seek(-1, SeekOrigin.Current);
            return true;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) source.Dispose();
            base.Dispose(disposing);
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
