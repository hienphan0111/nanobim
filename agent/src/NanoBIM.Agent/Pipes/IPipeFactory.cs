using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using NanoBIM.Agent.Identity;

namespace NanoBIM.Agent.Pipes;

public interface IPipeFactory
{
    /// <param name="first">True for the very first instance of the pipe; Windows then refuses to join an existing pipe of that name.</param>
    NamedPipeServerStream Create(string pipeShortName, bool first);
}

/// <summary>Non-Windows (and test) factory: <c>CurrentUserOnly</c> restricts the socket file to the current user.</summary>
public sealed class DefaultPipeFactory : IPipeFactory
{
    public NamedPipeServerStream Create(string pipeShortName, bool first) =>
        new(pipeShortName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte,
            PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
}

[SupportedOSPlatform("windows")]
public sealed class WindowsPipeFactory(IUserIdentity identity) : IPipeFactory
{
    public NamedPipeServerStream Create(string pipeShortName, bool first)
    {
        var sid = new SecurityIdentifier(identity.GetUserSid());
        var security = new PipeSecurity();
        security.SetOwner(sid);
        security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
        // PipeOptions.CurrentUserOnly is deliberately not combined with the explicit PipeSecurity: the DACL above
        // (single FullControl entry for the current SID, no Everyone/Authenticated Users/Administrators) is the
        // stricter, testable rule, and .NET does not let both specify the security descriptor.
        var options = PipeOptions.Asynchronous | (first ? PipeOptions.FirstPipeInstance : PipeOptions.None);
        return NamedPipeServerStreamAcl.Create(pipeShortName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances,
            PipeTransmissionMode.Byte, options, 0, 0, security);
    }
}
