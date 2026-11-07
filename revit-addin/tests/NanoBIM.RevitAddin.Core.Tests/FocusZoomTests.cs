using Xunit;
using NanoBIM.RevitAddin.Core.Work;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class FocusZoomTests
{
    [Fact]
    public void Union_of_two_boxes_spans_both()
    {
        var u = FocusZoom.Union(new FocusBox?[] { new(0, 0, 0, 1, 1, 1), null, new(-2, 0.5, 0, 0.5, 3, 4) });
        Assert.Equal(new FocusBox(-2, 0, 0, 1, 3, 4), u);
    }

    [Fact]
    public void No_boxes_means_no_zoom()
    {
        Assert.Null(FocusZoom.Union(Array.Empty<FocusBox?>()));
        Assert.Null(FocusZoom.ZoomTarget(new FocusBox?[] { null, null }));
    }

    [Fact]
    public void Degenerate_union_is_not_zoomed()
    {
        Assert.Null(FocusZoom.ZoomTarget(new FocusBox?[] { new(1, 1, 1, 1, 2, 2) }));
        Assert.Null(FocusZoom.ZoomTarget(new FocusBox?[] { new(0, 0, 0, 1, 1, 5e-7) }));
    }

    [Fact]
    public void Valid_union_is_the_zoom_target()
    {
        var box = new FocusBox(0, 0, 0, 1, 1, 1);
        Assert.Equal(box, FocusZoom.ZoomTarget(new FocusBox?[] { box }));
    }
}
