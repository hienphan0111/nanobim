using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>
/// One snapshot read, run in time-budgeted slices on Revit's thread. Elements are buffered, cut into chunks of at
/// most 200 elements / 512 KiB and sent with adapter.snapshotChunk, one in flight at a time. RunSlice never throws.
/// Logs carry counts and codes only: never UniqueIds, keys or values.
/// </summary>
public sealed class SnapshotJob : IWorkJob
{
    public const string ChunkMethod = "adapter.snapshotChunk";
    public const int MaxChunkElements = 200;
    public const int MaxChunkBytes = 512 * 1024;
    public const int MaxElementBytes = 256 * 1024;
    public static readonly TimeSpan ChunkTimeout = TimeSpan.FromSeconds(30);

    private enum Phase { NotStarted, Reading, Finishing, Done }

    private readonly record struct Buffered(JsonObject Node, int Size);

    private readonly record struct Outgoing(JsonObject Payload, bool IsFinal);

    private readonly WorkItem _work;
    private readonly IAdapterRequestChannel _channel;
    private readonly ISnapshotReader _reader;
    private readonly IDocumentStatusSource _documents;
    private readonly TimeProvider _time;
    private readonly IAdapterLog _log;
    private readonly Action _raise;
    private readonly Action<WorkItem> _done;
    private readonly object _gate = new();
    private readonly List<Buffered> _buffer = new();

    private Phase _phase = Phase.NotStarted;
    private IReadOnlyList<string> _refs = Array.Empty<string>();
    private int _next;
    private long _expected;
    private long _read;
    private long _failed;
    private long _bytes;
    private bool _limitHit;
    private bool _invalidated;
    private bool _inFlight;
    private bool _waiting;
    private long _seq;
    private long _lastEpoch;
    private string? _finalState;
    private string? _finalCode;
    private Outgoing? _pending;

    public SnapshotJob(
        WorkItem work,
        IAdapterRequestChannel channel,
        ISnapshotReader reader,
        IDocumentStatusSource documents,
        TimeProvider time,
        IAdapterLog log,
        Action raise,
        Action<WorkItem> done)
    {
        _work = work ?? throw new ArgumentNullException(nameof(work));
        _channel = channel ?? throw new ArgumentNullException(nameof(channel));
        _reader = reader ?? throw new ArgumentNullException(nameof(reader));
        _documents = documents ?? throw new ArgumentNullException(nameof(documents));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _raise = raise ?? throw new ArgumentNullException(nameof(raise));
        _done = done ?? throw new ArgumentNullException(nameof(done));
        _lastEpoch = work.Epoch;
    }

    /// <summary>Session generation the work was taken in.</summary>
    public long Generation => _work.Generation;

    /// <summary>
    /// The session ended: stop at once and send nothing more. The agent fails the work on disconnect, and the
    /// poller already dropped its record of this job, so no completion is reported either.
    /// </summary>
    public void Invalidate()
    {
        lock (_gate)
        {
            _invalidated = true;
            if (_phase == Phase.Done) return;
            _phase = Phase.Done;
            _inFlight = false;
            _pending = null;
            _buffer.Clear();
            _finalState ??= "FAILED";
        }
    }

    /// <summary>The terminal state decided for the job (COMPLETE, PARTIAL, STALE, FAILED), or null while it runs.</summary>
    public string? FinalState
    {
        get { lock (_gate) return _finalState; }
    }

    public bool IsDone
    {
        get { lock (_gate) return _phase == Phase.Done; }
    }

    /// <summary>Reads until the budget is spent. Never throws; any error becomes a FAILED final.</summary>
    public void RunSlice(TimeSpan budget)
    {
        var raise = false;
        try
        {
            lock (_gate)
            {
                if (_phase == Phase.Done || _phase == Phase.Finishing) return;
                try
                {
                    raise = SliceCore(budget);
                }
                catch (Exception ex)
                {
                    SafeLog("warn", "snapshot.slice_failed", ex.GetType().Name);
                    Finish("FAILED", "READ_EXCEPTION");
                }
                Pump();
            }
        }
        catch (Exception ex)
        {
            SafeLog("warn", "snapshot.slice_failed", ex.GetType().Name);
        }
        if (raise)
        {
            try
            {
                _raise();
            }
            catch (Exception ex)
            {
                SafeLog("warn", "snapshot.raise_failed", ex.GetType().Name);
                lock (_gate) Abort();
            }
        }
    }

    // Returns true when another slice is needed.
    private bool SliceCore(TimeSpan budget)
    {
        if (_phase == Phase.NotStarted)
        {
            _phase = Phase.Reading;
            if (!Start()) return false;
        }
        var t0 = _time.GetTimestamp();
        var readingDone = false;
        while (true)
        {
            if (_next >= _refs.Count) { readingDone = true; break; }
            if (_read >= _work.MaxElements || _bytes >= _work.MaxBytes) { _limitHit = true; break; }
            if (_time.GetElapsedTime(t0) >= budget) break;
            if (ChunkReady())
            {
                if (_inFlight)
                {
                    // Back-pressure: do not read past one buffered chunk. The reply re-raises.
                    _waiting = true;
                    // Every slice exit checks the document before it waits; a close or epoch bump ends the job now.
                    CheckDocument();
                    return false;
                }
                BeginSend();
            }
            ReadOne();
            if (_limitHit) break;
        }

        if (!CheckDocument() && _phase == Phase.Reading && (readingDone || _limitHit))
        {
            var state = _limitHit || _failed > 0 || _read != _expected ? "PARTIAL" : "COMPLETE";
            Finish(state, null);
        }
        return _phase == Phase.Reading;
    }

    private bool Start()
    {
        foreach (var f in _work.Fields)
        {
            if (f.StartsWith("builtin:", StringComparison.Ordinal) && !_reader.IsKnownBuiltin(f.Substring("builtin:".Length)))
            {
                Finish("FAILED", "UNKNOWN_BUILTIN");
                return false;
            }
        }
        if (CheckDocument()) return false;
        var resolved = _reader.Resolve(_work.Scope, _work.DocumentKey);
        if (resolved.IsFailure)
        {
            Finish("FAILED", resolved.FailureCode);
            return false;
        }
        _refs = resolved.Refs;
        _expected = resolved.Expected;
        return true;
    }

    // Applies the FAILED and STALE rules. Returns true when it finished the job.
    private bool CheckDocument()
    {
        var status = _documents.GetStatus(_work.DocumentKey);
        if (status is null)
        {
            Finish("FAILED", "DOCUMENT_CLOSED");
            return true;
        }
        _lastEpoch = status.Epoch;
        var needsActive = _work.Scope["kind"]?.GetValue<string>() is "SELECTED_ELEMENTS" or "ACTIVE_VIEW";
        if (needsActive && !status.Active)
        {
            Finish("FAILED", "DOCUMENT_NOT_ACTIVE");
            return true;
        }
        if (status.Epoch != _work.Epoch)
        {
            Finish("STALE", "EPOCH_CHANGED");
            return true;
        }
        return false;
    }

    private void ReadOne()
    {
        var elementRef = _refs[_next++];
        var result = _reader.Read(elementRef, _work.Fields);
        if (result.Element is null)
        {
            _failed++;
            return;
        }
        JsonObject node;
        int size;
        try
        {
            node = ToJson(result.Element);
            size = Encoding.UTF8.GetByteCount(node.ToJsonString());
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or NotSupportedException)
        {
            _failed++;
            return;
        }
        if (size > MaxElementBytes)
        {
            _failed++;
            return;
        }
        if (_bytes + size > _work.MaxBytes)
        {
            _limitHit = true;
            return;
        }
        _buffer.Add(new Buffered(node, size));
        _read++;
        _bytes += size;
    }

    private static JsonObject ToJson(ElementDto e)
    {
        var path = new JsonArray();
        foreach (var p in e.LinkInstancePath) path.Add(JsonValue.Create(p));
        var parameters = new JsonArray();
        foreach (var p in e.Parameters)
        {
            var o = new JsonObject
            {
                ["parameterIdentity"] = p.ParameterIdentity,
                ["value"] = p.Value switch
                {
                    null => null,
                    string s => JsonValue.Create(s),
                    bool b => JsonValue.Create(b),
                    int i => JsonValue.Create(i),
                    long l => JsonValue.Create(l),
                    double d => JsonValue.Create(d),
                    _ => throw new NotSupportedException("value type"),
                },
            };
            if (p.Unit is not null) o["unit"] = p.Unit;
            parameters.Add(o);
        }
        return new JsonObject
        {
            ["uniqueId"] = e.UniqueId,
            ["documentKey"] = e.DocumentKey,
            ["linkInstancePath"] = path,
            ["parameters"] = parameters,
        };
    }

    // Budgets the serialized elements array: two brackets, the elements and one comma between neighbours.
    private int CutCount()
    {
        var n = 0;
        long bytes = 2;
        while (n < _buffer.Count && n < MaxChunkElements)
        {
            var next = bytes + _buffer[n].Size + (n > 0 ? 1 : 0);
            if (next > MaxChunkBytes) break;
            bytes = next;
            n++;
        }
        return n;
    }

    // True when the buffer holds a complete chunk: the next element would not fit into it.
    private bool ChunkReady()
    {
        var n = CutCount();
        return n > 0 && (n == MaxChunkElements || n < _buffer.Count);
    }

    private void BeginSend()
    {
        var n = CutCount();
        BuildChunk(n, withFinal: false);
    }

    private void BuildChunk(int n, bool withFinal)
    {
        var elements = new JsonArray();
        for (var i = 0; i < n; i++) elements.Add(_buffer[i].Node);
        _buffer.RemoveRange(0, n);
        JsonNode? final = null;
        if (withFinal)
        {
            final = new JsonObject
            {
                ["state"] = _finalState,
                ["epochEnd"] = _lastEpoch,
                ["coverage"] = new JsonObject
                {
                    ["expected"] = _expected,
                    ["read"] = _read,
                    ["unsupported"] = 0L,
                    ["failed"] = _failed,
                },
            };
        }
        var payload = new JsonObject
        {
            ["workId"] = _work.WorkId.ToString("D", CultureInfo.InvariantCulture),
            ["seq"] = _seq++,
            ["elements"] = elements,
            ["final"] = final,
        };
        _inFlight = true;
        _pending = new Outgoing(payload, withFinal);
    }

    private void Finish(string state, string? code)
    {
        if (_phase == Phase.Finishing || _phase == Phase.Done) return;
        _phase = Phase.Finishing;
        _finalState = state;
        _finalCode = code;
        _waiting = false;
        SafeLog("info", "snapshot.final", $"{state}:{code ?? "-"}:expected={_expected}:read={_read}:failed={_failed}");
    }

    // Starts the next chunk when finishing and none is in flight, then hands any pending send off Revit's thread.
    private void Pump()
    {
        if (_phase == Phase.Finishing && !_inFlight)
        {
            var n = CutCount();
            BuildChunk(n, withFinal: n == _buffer.Count);
        }
        if (_pending is { } send)
        {
            _pending = null;
            _ = Task.Run(() => SendAsync(send));
        }
    }

    private async Task SendAsync(Outgoing send)
    {
        JsonObject reply;
        try
        {
            using var cts = new CancellationTokenSource(ChunkTimeout);
            Task<JsonObject> pendingReply;
            lock (_gate)
            {
                // A job whose session ended never sends: the chunk must not reach a replacement session.
                // The request is queued under the gate so Invalidate cannot slip in between check and send.
                if (_phase == Phase.Done) return;
                pendingReply = _channel.SendRequestAsync(ChunkMethod, send.Payload, cts.Token);
            }
            reply = await pendingReply.ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            SafeLog("warn", "snapshot.chunk_send_failed", ex.GetType().Name);
            lock (_gate) Abort();
            return;
        }

        var raise = false;
        var finished = false;
        try
        {
            lock (_gate)
            {
                if (_phase == Phase.Done) return;
                _inFlight = false;
                if (!TryContinue(reply, out var cont))
                {
                    SafeLog("warn", "snapshot.chunk_reply_invalid", "REPLY_INVALID");
                    Abort();
                    return;
                }
                if (!cont)
                {
                    // The agent abandoned the work: the job ends FAILED locally.
                    _finalState = "FAILED";
                    _finalCode = "AGENT_STOPPED";
                    SafeLog("info", "snapshot.final", "FAILED:AGENT_STOPPED");
                    Abort();
                    return;
                }
                if (send.IsFinal)
                {
                    _phase = Phase.Done;
                    finished = true;
                }
                else
                {
                    if (_waiting)
                    {
                        _waiting = false;
                        raise = true;
                    }
                    Pump();
                }
            }
        }
        catch (Exception ex)
        {
            SafeLog("warn", "snapshot.reply_failed", ex.GetType().Name);
            lock (_gate) Abort();
            return;
        }
        if (finished) NotifyDone();
        if (raise)
        {
            try
            {
                _raise();
            }
            catch (Exception ex)
            {
                SafeLog("warn", "snapshot.raise_failed", ex.GetType().Name);
                lock (_gate) Abort();
            }
        }
    }

    private static bool TryContinue(JsonObject reply, out bool cont)
    {
        cont = false;
        if (reply["ok"] is JsonValue ok && ok.TryGetValue<bool>(out var okValue) && !okValue) return false;
        if (reply["result"] is not JsonObject result) return false;
        return result["continue"] is JsonValue c && c.TryGetValue<bool>(out cont);
    }

    // Ends the job locally without a further send; caller holds the gate. The agent fails the work on disconnect.
    private void Abort()
    {
        if (_phase == Phase.Done) return;
        _phase = Phase.Done;
        _inFlight = false;
        _pending = null;
        _buffer.Clear();
        if (_finalState is null) _finalState = "FAILED";
        Task.Run(NotifyDone);
    }

    private void NotifyDone()
    {
        lock (_gate)
        {
            if (_invalidated) return;
        }
        try
        {
            _done(_work);
        }
        catch (Exception ex)
        {
            SafeLog("warn", "snapshot.done_failed", ex.GetType().Name);
        }
    }

    private void SafeLog(string level, string name, string detail)
    {
        try
        {
            _log.Write(level, name, detail);
        }
        catch (Exception)
        {
            // logging must not break the job
        }
    }
}
