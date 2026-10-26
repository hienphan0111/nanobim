namespace NanoBIM.Agent.Credentials;

/// <summary>Holds the device credential in memory only. The token never appears in ToString or record printing.</summary>
public sealed class DeviceCredentialStore
{
    public sealed class Credential
    {
        private readonly string _token;

        public Credential(Guid deviceId, string token, string expiresAt)
        {
            DeviceId = deviceId;
            _token = token ?? throw new ArgumentNullException(nameof(token));
            ExpiresAt = expiresAt ?? throw new ArgumentNullException(nameof(expiresAt));
        }

        public Guid DeviceId { get; }
        public string Token => _token;
        public string ExpiresAt { get; }

        public override string ToString() => $"DeviceCredential {{ DeviceId = {DeviceId} }}";
    }

    private Credential? _current;

    public void Set(Credential credential) => Volatile.Write(ref _current, credential ?? throw new ArgumentNullException(nameof(credential)));

    public void Clear() => Volatile.Write(ref _current, null);

    public bool TryGet(out Credential credential)
    {
        var c = Volatile.Read(ref _current);
        credential = c!;
        return c is not null;
    }

    public override string ToString() => "DeviceCredentialStore";
}
