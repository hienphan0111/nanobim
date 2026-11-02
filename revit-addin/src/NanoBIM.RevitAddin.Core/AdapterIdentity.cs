using System.Globalization;
using System.Text.RegularExpressions;

namespace NanoBIM.RevitAddin.Core;

public sealed record AdapterIdentity(
    string AdapterBuildHash,
    string AdapterContractVersion,
    int RevitMajor,
    string RevitBuild,
    int ProcessId,
    Guid SessionId)
{
    public const string ContractVersion = "2.1";
    private const int MinRevitMajor = 2020;
    private static readonly Regex HashPattern = new(@"^[a-f0-9]{64}\z", RegexOptions.CultureInvariant);

    public static AdapterIdentity Create(string versionNumber, string versionBuild, int processId, Guid sessionId, string adapterBuildHash)
    {
        if (!int.TryParse(versionNumber, NumberStyles.None, CultureInfo.InvariantCulture, out var major) || major < MinRevitMajor)
        {
            throw new ArgumentException("versionNumber must be an integer >= 2020.", nameof(versionNumber));
        }
        if (string.IsNullOrEmpty(versionBuild))
        {
            throw new ArgumentException("versionBuild must be non-empty.", nameof(versionBuild));
        }
        if (processId < 1)
        {
            throw new ArgumentException("processId must be >= 1.", nameof(processId));
        }
        if (adapterBuildHash is null || !HashPattern.IsMatch(adapterBuildHash))
        {
            throw new ArgumentException("adapterBuildHash must be 64 lowercase hex characters.", nameof(adapterBuildHash));
        }
        return new AdapterIdentity(adapterBuildHash, ContractVersion, major, versionBuild, processId, sessionId);
    }
}
