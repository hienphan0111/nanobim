using System.Text;
using System.Text.Json;

namespace NanoBIM.RevitAddin.Core;

public interface IAdapterLog
{
    void Write(string level, string eventName, string? detail = null);
}

public sealed class FileAdapterLog : IAdapterLog
{
    private readonly string _path;
    private readonly long _maxBytes;
    private readonly object _gate = new();

    public FileAdapterLog(string path, long maxBytes = 1_048_576)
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
                ["ts"] = DateTimeOffset.UtcNow.ToString("O", System.Globalization.CultureInfo.InvariantCulture),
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
                    File.Move(_path, _path + ".1", overwrite: true);
                }
                using var fs = new FileStream(_path, FileMode.Append, FileAccess.Write, FileShare.Read);
                fs.Write(bytes, 0, bytes.Length);
            }
        }
        catch (Exception)
        {
            // never throws
        }
    }
}
