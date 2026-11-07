namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>Camera conversion from Revit internal feet to metres; the converter is injected so no UnitUtils is needed.</summary>
public static class CaptureCameraConverter
{
    public static CaptureCamera ToMetres(
        CaptureVector eyeFeet,
        CaptureVector forward,
        CaptureVector up,
        Func<double, double> feetToMetres)
        => new(
            new CaptureVector(feetToMetres(eyeFeet.X), feetToMetres(eyeFeet.Y), feetToMetres(eyeFeet.Z)),
            forward,
            up);
}
