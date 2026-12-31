// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.IO.Pipes;
using System.Text;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// Newline-delimited JSON over a named pipe: the transport of both the app's pipe (Engine, this pwsh
/// is the client) and the administrator helper's pipe (AdminClient is the server, AdminHost the client).
/// One reader at a time; writes are serialized by a lock.
/// </summary>
/// <remarks>
/// Pipe handles must be opened asynchronous (overlapped): on a synchronous handle the reader thread's
/// pending read blocks every write.
/// </remarks>
internal sealed class JsonLines : IDisposable
{
    private readonly PipeStream _stream;
    private readonly StreamReader _reader;
    private readonly StreamWriter _writer;
    private readonly object _writeLock = new();
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = null };

    public JsonLines(PipeStream stream)
    {
        if (!stream.IsAsync) throw new ArgumentException("The pipe must be opened with PipeOptions.Asynchronous.", nameof(stream));
        _stream = stream;
        _reader = new StreamReader(stream, new UTF8Encoding(false));
        _writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
    }

    /// <summary>Connects to a pipe server as an overlapped client.</summary>
    public static JsonLines Connect(string name, int timeoutMs, Func<NamedPipeClientStream, bool>? verify = null)
    {
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        try
        {
            client.Connect(timeoutMs);
            if (verify is not null && !verify(client)) throw new UnauthorizedAccessException("An unexpected process serves the pipe " + name + ".");
            return new JsonLines(client);
        }
        catch
        {
            client.Dispose();
            throw;
        }
    }

    public PipeStream Stream => _stream;

    public bool Connected => _stream.IsConnected;

    /// <summary>Writes one message; throws IOException when the other end has gone.</summary>
    public void Send(object message)
    {
        var line = JsonSerializer.Serialize(message, Json);
        lock (_writeLock) _writer.WriteLine(line);
    }

    /// <summary>Writes one message, ignoring a broken pipe; false when it could not be written.</summary>
    public bool TrySend(object message)
    {
        try
        {
            Send(message);
            return true;
        }
        catch (IOException) { return false; }
        catch (ObjectDisposedException) { return false; }
        // The pipe was closed during the write.
        catch (OperationCanceledException) { return false; }
    }

    /// <summary>
    /// The next message; null when the other end has gone. A line that is not JSON is skipped and handed to
    /// <paramref name="onBadLine"/>, or, without one, throws.
    /// </summary>
    public JsonElement? Read(Action<Exception>? onBadLine = null)
    {
        while (true)
        {
            string? line;
            try { line = _reader.ReadLine(); }
            catch (IOException) { return null; }
            catch (ObjectDisposedException) { return null; }
            if (line is null) return null;
            if (line.Length == 0) continue;
            try
            {
                using var doc = JsonDocument.Parse(line);
                return doc.RootElement.Clone();
            }
            catch (JsonException ex) when (onBadLine is not null)
            {
                onBadLine(ex);
            }
        }
    }

    /// <summary>
    /// Reads on a background thread until the other end goes, handing each message to <paramref name="onMessage"/>.
    /// A line that is not JSON, or a message <paramref name="onMessage"/> throws on, goes to <paramref name="onError"/>.
    /// </summary>
    public void StartReading(string threadName, Action<JsonElement> onMessage, Action<Exception> onError, Action? onClosed = null)
    {
        var thread = new Thread(() =>
        {
            while (Read(onError) is { } m)
            {
                try { onMessage(m); }
                catch (Exception ex) { onError(ex); }
            }
            onClosed?.Invoke();
        })
        { IsBackground = true, Name = threadName };
        thread.Start();
    }

    public void Dispose()
    {
        try { _stream.Dispose(); } catch { /* already broken */ }
    }
}
