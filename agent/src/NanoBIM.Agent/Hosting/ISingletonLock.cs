namespace NanoBIM.Agent.Hosting;

public interface ISingletonLock : IDisposable
{
    bool TryAcquire();
}

/// <summary>
/// Named-mutex lock. Mutexes have thread affinity, so the mutex is created,
/// waited on and released on one dedicated thread.
/// </summary>
public sealed class NamedMutexSingletonLock : ISingletonLock
{
    private readonly string _name;
    private readonly object _gate = new();
    private readonly ManualResetEventSlim _release = new(false);
    private Thread? _thread;
    private bool _disposed;

    public NamedMutexSingletonLock(string mutexName) => _name = mutexName;

    public bool TryAcquire()
    {
        var acquired = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_thread is not null)
            {
                throw new InvalidOperationException("Lock already acquired.");
            }
            _thread = new Thread(() => Run(acquired)) { IsBackground = true, Name = "singleton-mutex" };
            _thread.Start();
        }
        var ok = acquired.Task.GetAwaiter().GetResult();
        if (!ok)
        {
            JoinThread();
        }
        return ok;
    }

    private void Run(TaskCompletionSource<bool> acquired)
    {
        Mutex? mutex = null;
        try
        {
            mutex = new Mutex(false, _name);
            bool got;
            try
            {
                got = mutex.WaitOne(0);
            }
            catch (AbandonedMutexException)
            {
                got = true;
            }
            acquired.SetResult(got);
            if (got)
            {
                _release.Wait();
                mutex.ReleaseMutex();
            }
        }
        catch (Exception ex)
        {
            acquired.TrySetException(ex);
        }
        finally
        {
            mutex?.Dispose();
        }
    }

    private void JoinThread()
    {
        Thread? t;
        lock (_gate)
        {
            t = _thread;
            _thread = null;
        }
        t?.Join();
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed)
            {
                return;
            }
            _disposed = true;
        }
        _release.Set();
        JoinThread();
        _release.Dispose();
    }
}
