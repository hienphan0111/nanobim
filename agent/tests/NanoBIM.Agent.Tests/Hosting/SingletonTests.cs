using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Identity;
using Xunit;

namespace NanoBIM.Agent.Tests.Hosting;

public class SingletonTests
{
    private static string RandomSid() => $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";

    private static T OnOtherThread<T>(Func<T> f) => Task.Factory
        .StartNew(f, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default)
        .GetAwaiter().GetResult();

    [Fact]
    public void Second_lock_fails_until_first_disposed()
    {
        var name = PipeNames.MutexName(RandomSid());
        using var first = new NamedMutexSingletonLock(name);
        Assert.True(first.TryAcquire());
        using (var second = new NamedMutexSingletonLock(name))
        {
            Assert.False(OnOtherThread(second.TryAcquire));
        }
        first.Dispose();
        using var third = new NamedMutexSingletonLock(name);
        Assert.True(OnOtherThread(third.TryAcquire));
    }

    [Fact]
    public void Different_sids_do_not_conflict()
    {
        using var a = new NamedMutexSingletonLock(PipeNames.MutexName(RandomSid()));
        using var b = new NamedMutexSingletonLock(PipeNames.MutexName(RandomSid()));
        Assert.True(a.TryAcquire());
        Assert.True(OnOtherThread(b.TryAcquire));
    }

    [Fact]
    public async Task Host_with_held_lock_returns_3_and_never_serves()
    {
        var sid = RandomSid();
        using var held = new NamedMutexSingletonLock(PipeNames.MutexName(sid));
        Assert.True(held.TryAcquire());
        var served = false;
        var err = new StringWriter();
        var code = await AgentHost.RunAsync(new AgentHostOptions(), new FixedUserIdentity(sid),
            n => new NamedMutexSingletonLock(n), (_, _) => { served = true; return Task.CompletedTask; },
            err, CancellationToken.None);
        Assert.Equal(3, code);
        Assert.False(served);
        Assert.Equal("mach-bim-agent: another instance is already running for this user" + err.NewLine, err.ToString());
    }

    [Fact]
    public async Task Lock_is_released_after_serve_returns_or_throws()
    {
        var sid = RandomSid();
        string? shortName = null;
        Task<int> Run(Func<string, CancellationToken, Task> serve) => AgentHost.RunAsync(
            new AgentHostOptions(), new FixedUserIdentity(sid),
            n => new NamedMutexSingletonLock(n), serve, new StringWriter(), CancellationToken.None);

        Assert.Equal(0, await Run((n, _) => { shortName = n; return Task.CompletedTask; }));
        Assert.Equal(PipeNames.PipeShortName(sid), shortName);
        await Assert.ThrowsAsync<InvalidOperationException>(
            () => Run((_, _) => throw new InvalidOperationException("boom")));
        Assert.Equal(0, await Run((_, _) => Task.CompletedTask));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Lock_is_held_across_await_and_released_after_async_completion(bool throwAfterAwait)
    {
        var sid = RandomSid();
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var run = AgentHost.RunAsync(new AgentHostOptions(), new FixedUserIdentity(sid),
            n => new NamedMutexSingletonLock(n), async (_, ct) =>
            {
                await finish.Task.WaitAsync(ct);
                if (throwAfterAwait)
                {
                    throw new InvalidOperationException("boom");
                }
            }, new StringWriter(), deadline.Token);

        try
        {
            Assert.False(run.IsCompleted);
            using var contender = new NamedMutexSingletonLock(PipeNames.MutexName(sid));
            Assert.False(contender.TryAcquire());
        }
        finally
        {
            finish.TrySetResult();
            if (throwAfterAwait)
            {
                await Assert.ThrowsAsync<InvalidOperationException>(() => run.WaitAsync(deadline.Token));
            }
            else
            {
                Assert.Equal(0, await run.WaitAsync(deadline.Token));
            }
        }

        using var following = new NamedMutexSingletonLock(PipeNames.MutexName(sid));
        Assert.True(following.TryAcquire());
    }
}
