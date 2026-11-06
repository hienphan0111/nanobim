namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>Result of picking the exported file: the bare file name, or a failure code.</summary>
public readonly record struct PickResult(string? FileName, string? FailureCode)
{
    public bool IsFailure => FailureCode is not null;
}

/// <summary>Picks the single exported PNG from the output directory and deletes strays. Pure file logic, no Revit.</summary>
public static class CaptureOutputPicker
{
    public static PickResult Pick(string outputDirectory, long maxBytes)
    {
        List<string> files;
        try
        {
            files = Directory.EnumerateFiles(outputDirectory).ToList();
        }
        catch (Exception)
        {
            return new PickResult(null, "EXPORT_FAILED");
        }

        var pngs = new List<string>();
        foreach (var path in files)
        {
            if (string.Equals(Path.GetExtension(path), ".png", StringComparison.OrdinalIgnoreCase))
            {
                pngs.Add(path);
                continue;
            }
            TryDelete(path);
        }

        if (pngs.Count != 1) return new PickResult(null, "EXPORT_FAILED");
        var png = pngs[0];
        long length;
        try
        {
            length = new FileInfo(png).Length;
        }
        catch (Exception)
        {
            return new PickResult(null, "EXPORT_FAILED");
        }
        if (length > maxBytes)
        {
            TryDelete(png);
            return new PickResult(null, "TOO_LARGE");
        }
        return new PickResult(Path.GetFileName(png), null);
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); } catch (Exception) { /* best effort; the job cleans up on failure */ }
    }
}
