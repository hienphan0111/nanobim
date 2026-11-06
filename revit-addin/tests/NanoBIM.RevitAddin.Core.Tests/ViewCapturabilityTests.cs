using NanoBIM.RevitAddin.Core.Documents;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class ViewCapturabilityTests
{
    [Theory]
    [InlineData("FloorPlan")]
    [InlineData("CeilingPlan")]
    [InlineData("EngineeringPlan")]
    [InlineData("AreaPlan")]
    [InlineData("Elevation")]
    [InlineData("Section")]
    [InlineData("ThreeD")]
    [InlineData("DraftingView")]
    [InlineData("DrawingSheet")]
    public void Capturable_types_are_accepted(string type) =>
        Assert.True(ViewCapturability.IsCapturable(new ActiveViewFacts("u", "n", type, false)));

    [Theory]
    [InlineData("Schedule")]
    [InlineData("Legend")]
    [InlineData("Walkthrough")]
    [InlineData("Rendering")]
    [InlineData("Report")]
    [InlineData("ProjectBrowser")]
    [InlineData("Undefined")]
    [InlineData("floorplan")]
    [InlineData("")]
    public void Other_types_are_rejected(string type) =>
        Assert.False(ViewCapturability.IsCapturable(new ActiveViewFacts("u", "n", type, false)));

    [Fact]
    public void Templates_are_never_capturable() =>
        Assert.False(ViewCapturability.IsCapturable(new ActiveViewFacts("u", "n", "FloorPlan", true)));
}
