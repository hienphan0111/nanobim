namespace NanoBIM.RevitAddin.Core.Documents;

/// <summary>Plain facts about the active Revit view. ViewType is the Revit ViewType enum name. No Revit types.</summary>
public sealed record ActiveViewFacts(string UniqueId, string Name, string ViewType, bool IsTemplate);
