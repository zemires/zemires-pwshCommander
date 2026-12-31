// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Buffers.Binary;
using System.Text;

namespace PwshCommander.Sftp.Ssh;

/// <summary>SSH's binary encoding (RFC 4251): big-endian numbers, strings with their length first. Reading past the end
/// is an <see cref="InvalidDataException"/>.</summary>
internal ref struct WireReader(ReadOnlySpan<byte> data)
{
    ReadOnlySpan<byte> rest = data;

    ReadOnlySpan<byte> Take(uint n)
    {
        if (n > rest.Length) throw new InvalidDataException("The data ends early.");
        var taken = rest[..(int)n];
        rest = rest[(int)n..];
        return taken;
    }

    public byte Byte() => Take(1)[0];

    public uint UInt32() => BinaryPrimitives.ReadUInt32BigEndian(Take(4));

    public byte[] Bytes() => Take(UInt32()).ToArray();

    public string Text() => Encoding.UTF8.GetString(Take(UInt32()));
}

internal sealed class WireWriter
{
    readonly MemoryStream data = new();

    public WireWriter Byte(byte b)
    {
        data.WriteByte(b);
        return this;
    }

    public WireWriter UInt32(uint n)
    {
        Span<byte> b = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(b, n);
        data.Write(b);
        return this;
    }

    public WireWriter UInt64(ulong n) => UInt32((uint)(n >> 32)).UInt32((uint)n);

    public WireWriter Bytes(ReadOnlySpan<byte> b)
    {
        UInt32((uint)b.Length);
        data.Write(b);
        return this;
    }

    public WireWriter Text(string s) => Bytes(Encoding.UTF8.GetBytes(s));

    public byte[] ToArray() => data.ToArray();
}

/// <summary>Public keys as SSH sends them: the type's name, then its numbers.</summary>
internal static class PublicKeys
{
    /// <summary>The key's type (<c>ssh-ed25519</c>), or '' when the bytes are no key.</summary>
    public static string Type(byte[] blob)
    {
        try { return new WireReader(blob).Text(); }
        catch (InvalidDataException) { return ""; }
    }

    /// <summary><c>SHA256:…</c>, as ssh shows it.</summary>
    public static string Fingerprint(byte[] blob) =>
        "SHA256:" + Convert.ToBase64String(System.Security.Cryptography.SHA256.HashData(blob)).TrimEnd('=');

    /// <summary>The key on an authorized_keys or .pub line (<c>type base64 comment</c>), or null.</summary>
    public static byte[]? FromLine(string line)
    {
        var parts = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
        return parts.Length < 2 ? null : FromBase64(parts[0], parts[1]);
    }

    /// <summary>The key when the text is Base64 of a key of that type, else null.</summary>
    public static byte[]? FromBase64(string type, string text)
    {
        try
        {
            var blob = Convert.FromBase64String(text);
            return Type(blob) == type ? blob : null;
        }
        catch (FormatException) { return null; }
    }
}
