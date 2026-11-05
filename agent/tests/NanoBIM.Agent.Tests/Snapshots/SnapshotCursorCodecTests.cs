using NanoBIM.Agent.Snapshots;
using Xunit;

namespace NanoBIM.Agent.Tests.Snapshots;

public class SnapshotCursorCodecTests
{
    [Fact]
    public void Round_trips_and_rejects_forgeries_and_other_keys()
    {
        var codec = new HmacSnapshotCursorCodec();
        var id = Guid.NewGuid();
        var c = codec.Encode(7, id);
        Assert.StartsWith("v1.", c);
        Assert.True(codec.TryDecode(c, out var offset, out var sid));
        Assert.Equal((7L, id), (offset, sid));
        Assert.False(codec.TryDecode(c + "x", out _, out _));
        Assert.False(codec.TryDecode("garbage", out _, out _));
        Assert.False(codec.TryDecode("v1.!!.!!", out _, out _));
        Assert.False(new HmacSnapshotCursorCodec().TryDecode(c, out _, out _));
    }
}
