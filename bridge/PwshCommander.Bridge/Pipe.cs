using System.IO.Pipes;
using System.Text;
using System.Text.Json;

namespace PwshCommander.Bridge;

/// <summary>
/// Newline-delimited JSON over a named pipe. The Electron main process is the server;
/// this pwsh process connects as the client. One reader thread, writes serialized by a lock.
/// </summary>
internal sealed class Pipe
{
    private readonly NamedPipeClientStream _stream;
    private readonly StreamWriter _writer;
    private readonly object _writeLock = new();
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = null };

    public Pipe(string name)
    {
        _stream = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        _stream.Connect(5000);
        _writer = new StreamWriter(_stream, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
    }

    public void Send(object message)
    {
        var line = JsonSerializer.Serialize(message, Json);
        lock (_writeLock)
        {
            try { _writer.WriteLine(line); }
            catch (IOException) { /* app went away; pwsh keeps working on its own */ }
            catch (ObjectDisposedException) { }
        }
    }

    public void StartReading(Action<JsonElement> onMessage)
    {
        var thread = new Thread(() =>
        {
            using var reader = new StreamReader(_stream, new UTF8Encoding(false));
            while (true)
            {
                string? line;
                try { line = reader.ReadLine(); }
                catch (IOException) { break; }
                if (line is null) break;
                if (line.Length == 0) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    onMessage(doc.RootElement.Clone());
                }
                catch (Exception ex)
                {
                    Send(new { t = "log", level = "error", message = "bad message: " + ex.Message });
                }
            }
        })
        { IsBackground = true, Name = "pwshCommander pipe reader" };
        thread.Start();
    }
}
