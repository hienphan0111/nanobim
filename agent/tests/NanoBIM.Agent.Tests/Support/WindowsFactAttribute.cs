using Xunit;

namespace NanoBIM.Agent.Tests.Support;

/// <summary>A <see cref="FactAttribute"/> that is skipped when not running on Windows.</summary>
public sealed class WindowsFactAttribute : FactAttribute
{
    public WindowsFactAttribute()
    {
        if (!OperatingSystem.IsWindows())
        {
            Skip = "Windows only";
        }
    }
}
