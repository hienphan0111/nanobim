using System.Reflection;
using System.Runtime.Versioning;
using Xunit;

namespace NanoBIM.Agent.Tests;

public class SmokeTests
{
    private static readonly Assembly AgentAssembly = Assembly.Load("NanoBIM.Agent");

    [Fact]
    public void Agent_assembly_loads_and_targets_net8()
    {
        var tfm = AgentAssembly.GetCustomAttribute<TargetFrameworkAttribute>();
        Assert.NotNull(tfm);
        Assert.Equal(".NETCoreApp,Version=v8.0", tfm.FrameworkName);
    }
}
