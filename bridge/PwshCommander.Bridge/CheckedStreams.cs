// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Buffers.Binary;
using System.IO.Compression;

namespace PwshCommander.Bridge;

/// <summary>A stream that is only read forward: what the checking streams below share.</summary>
internal abstract class ReadOnlyStream : Stream
{
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
    public abstract override int Read(Span<byte> buffer);
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}

/// <summary>Content whose CRC-32 the archive states: reading it to its end fails when they differ. SharpCompress does not check a 7z's, and .NET a zip's only in newer versions.</summary>
internal sealed class CrcStream(Stream inner, uint expected, string name) : ReadOnlyStream
{
    private uint _crc = uint.MaxValue;

    public override int Read(Span<byte> buffer)
    {
        var n = inner.Read(buffer);
        if (n > 0) _crc = Update(_crc, buffer[..n]);
        else if (buffer.Length > 0 && ~_crc != expected) throw new InvalidDataException("The archive is damaged (wrong checksum): " + name);
        return n;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) inner.Dispose();
        base.Dispose(disposing);
    }

    // Eight tables: eight bytes a step.
    private static readonly uint[][] Tables = MakeTables();

    private static uint[][] MakeTables()
    {
        var t = new uint[8][];
        for (var k = 0; k < 8; k++) t[k] = new uint[256];
        for (uint i = 0; i < 256; i++)
        {
            var c = i;
            for (var b = 0; b < 8; b++) c = (c & 1) != 0 ? 0xEDB88320 ^ (c >> 1) : c >> 1;
            t[0][i] = c;
        }
        for (var k = 1; k < 8; k++)
            for (var i = 0; i < 256; i++) t[k][i] = (t[k - 1][i] >> 8) ^ t[0][t[k - 1][i] & 255];
        return t;
    }

    private static uint Update(uint crc, ReadOnlySpan<byte> data)
    {
        var t = Tables;
        while (data.Length >= 8)
        {
            var a = crc ^ BinaryPrimitives.ReadUInt32LittleEndian(data);
            var b = BinaryPrimitives.ReadUInt32LittleEndian(data[4..]);
            crc = t[7][a & 255] ^ t[6][a >> 8 & 255] ^ t[5][a >> 16 & 255] ^ t[4][a >> 24]
                ^ t[3][b & 255] ^ t[2][b >> 8 & 255] ^ t[1][b >> 16 & 255] ^ t[0][b >> 24];
            data = data[8..];
        }
        foreach (var x in data) crc = t[0][(crc ^ x) & 255] ^ (crc >> 8);
        return crc;
    }
}

/// <summary>
/// The content of a gzip file. GZipStream takes the end of a file cut short for the end of its content; this fails
/// there. How it knows: a small gzip part of its own follows the file, and it comes out at the end only when
/// everything before it was complete. Disposing the stream closes the file.
/// </summary>
internal sealed class GzipContent : ReadOnlyStream
{
    private static readonly byte[] Mark = "\u0001pwshCommander-end\u0002"u8.ToArray();
    private static readonly byte[] MarkPart = Pack(Mark);

    private readonly Stream _file;
    private readonly GZipStream _gz;
    private readonly byte[] _buffer = new byte[1 << 16];
    private int _start, _end;
    private long _total;
    private bool _ended;

    public GzipContent(Stream file)
    {
        _file = file;
        _gz = new GZipStream(new Followed(file, MarkPart), CompressionMode.Decompress);
    }

    private static byte[] Pack(byte[] data)
    {
        using var ms = new MemoryStream();
        using (var gz = new GZipStream(ms, CompressionLevel.Fastest)) gz.Write(data);
        return ms.ToArray();
    }

    public override int Read(Span<byte> buffer)
    {
        if (buffer.Length == 0) return 0;
        // As many bytes as the mark is long are held back: they may be the mark.
        while (!_ended && _end - _start <= Mark.Length)
        {
            if (_start > 0)
            {
                _buffer.AsSpan(_start, _end - _start).CopyTo(_buffer);
                (_start, _end) = (0, _end - _start);
            }
            int n;
            try { n = _gz.Read(_buffer, _end, _buffer.Length - _end); }
            // The mark was read as the rest of the cut content.
            catch (InvalidDataException ex) { throw new InvalidDataException(Damaged, ex); }
            _end += n;
            _total += n;
            if (n > 0) continue;
            _ended = true;
            if (_buffer.AsSpan(_start, _end - _start).EndsWith(Mark)) _end -= Mark.Length;
            else if (!LengthStated()) throw new InvalidDataException(Damaged);
        }
        var give = Math.Min(buffer.Length, _end - _start - (_ended ? 0 : Mark.Length));
        _buffer.AsSpan(_start, give).CopyTo(buffer);
        _start += give;
        return give;
    }

    private const string Damaged = "The file is damaged or incomplete";

    /// <summary>
    /// Something else than gzip follows the content (padding, a signature), so the mark was not reached: complete when
    /// the length read is stated near the file's end, as a gzip part does in its last bytes.
    /// </summary>
    private bool LengthStated()
    {
        if (!_file.CanSeek) return false;
        var tail = new byte[(int)Math.Min(_file.Length, 1 << 16)];
        _file.Position = _file.Length - tail.Length;
        _file.ReadExactly(tail);
        var stated = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(stated, unchecked((uint)_total));
        return tail.AsSpan().IndexOf(stated) >= 0;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _gz.Dispose();
            _file.Dispose();
        }
        base.Dispose(disposing);
    }

    /// <summary>A stream, and then some bytes.</summary>
    private sealed class Followed(Stream first, byte[] then) : ReadOnlyStream
    {
        private int _at = -1;

        public override int Read(Span<byte> buffer)
        {
            if (_at < 0)
            {
                var n = first.Read(buffer);
                if (n > 0 || buffer.Length == 0) return n;
                _at = 0;
            }
            var give = Math.Min(buffer.Length, then.Length - _at);
            then.AsSpan(_at, give).CopyTo(buffer);
            _at += give;
            return give;
        }
    }
}
