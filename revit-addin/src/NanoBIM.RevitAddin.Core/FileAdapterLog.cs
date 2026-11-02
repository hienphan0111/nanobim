using System.Globalization;
using System.Text;
using System.Text.Json;

namespace NanoBIM.RevitAddin.Core;

/// <summary>One UTF-8 JSON line per event, rotated once to <c>&lt;path&gt;.1</c> at the cap. Never throws.</summary>
public sealed class FileAdapterLog : IAdapterLog
{
    private readonly string _path;
    private readonly long _maxBytes;
    private readonly object _gate = new();

    /// <summary>1 MiB, the cap confirmed on issue #406.</summary>
    public const long DefaultMaxBytes = 1_048_576;

    public FileAdapterLog(string path, long maxBytes = DefaultMaxBytes)
    {
        _path = path;
        _maxBytes = maxBytes;
    }

    public static string DefaultPath() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MachBIM", "logs", "revit-addin.log");

    public void Write(string level, string eventName, string? detail = null)
    {
        try
        {
            var obj = new Dictionary<string, string?>
            {
                ["ts"] = DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture),
                ["level"] = level,
                ["event"] = eventName,
            };
            if (detail is not null)
            {
                obj["detail"] = detail;
            }
            var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(obj) + "\n");
            lock (_gate)
            {
                var dir = Path.GetDirectoryName(Path.GetFullPath(_path));
                if (!string.IsNullOrEmpty(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                var existing = File.Exists(_path) ? new FileInfo(_path).Length : 0;
                if (existing > 0 && existing + bytes.Length > _maxBytes)
                {
#if NET
                    File.Move(_path, _path + ".1", overwrite: true);
#else
                    Net48Compat.MoveOverwrite(_path, _path + ".1");
#endif
                }
                using var fs = new FileStream(_path, FileMode.Append, FileAccess.Write, FileShare.Read);
                fs.Write(bytes, 0, bytes.Length);
            }
        }
        catch (Exception)
        {
            // Logging must never take the add-in down, so every I/O failure is dropped.
        }
    }
}
