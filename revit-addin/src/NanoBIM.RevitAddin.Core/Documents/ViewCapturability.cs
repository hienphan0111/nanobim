namespace NanoBIM.RevitAddin.Core.Documents;

/// <summary>Which views can be exported as an image. Pure; shared by the tracker and the shell capturer.</summary>
public static class ViewCapturability
{
    private static readonly HashSet<string> Types = new(StringComparer.Ordinal)
    {
        "FloorPlan", "CeilingPlan", "EngineeringPlan", "AreaPlan", "Elevation", "Section", "ThreeD", "DraftingView", "DrawingSheet",
    };

    public static bool IsCapturable(ActiveViewFacts? view) =>
        view is not null && !view.IsTemplate && Types.Contains(view.ViewType);
}
