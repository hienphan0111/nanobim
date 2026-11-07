namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>An axis-aligned box in Revit internal units (feet). A plain DTO.</summary>
public sealed record FocusBox(double MinX, double MinY, double MinZ, double MaxX, double MaxY, double MaxZ);

/// <summary>Pure zoom decision: the union of the elements' boxes, or null when the view should not be zoomed.</summary>
public static class FocusZoom
{
    /// <summary>A union with any extent below this (feet) is degenerate and is not zoomed to.</summary>
    public const double MinExtent = 1e-6;

    public static FocusBox? Union(IEnumerable<FocusBox?> boxes)
    {
        if (boxes is null) throw new ArgumentNullException(nameof(boxes));
        FocusBox? u = null;
        foreach (var b in boxes)
        {
            if (b is null) continue;
            u = u is null
                ? b
                : new FocusBox(
                    Math.Min(u.MinX, b.MinX), Math.Min(u.MinY, b.MinY), Math.Min(u.MinZ, b.MinZ),
                    Math.Max(u.MaxX, b.MaxX), Math.Max(u.MaxY, b.MaxY), Math.Max(u.MaxZ, b.MaxZ));
        }
        return u;
    }

    /// <summary>The box to zoom to, or null when there is no box or the union is degenerate (best-effort zoom).</summary>
    public static FocusBox? ZoomTarget(IEnumerable<FocusBox?> boxes)
    {
        var u = Union(boxes);
        if (u is null) return null;
        var ok = u.MaxX - u.MinX >= MinExtent && u.MaxY - u.MinY >= MinExtent && u.MaxZ - u.MinZ >= MinExtent;
        return ok ? u : null;
    }
}
