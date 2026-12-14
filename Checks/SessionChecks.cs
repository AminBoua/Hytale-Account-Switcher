using System.Diagnostics;
using System.Reflection;
using System.Text.Json;

namespace HytaleAccounts.Checks;

internal static class SessionChecks
{
    internal static async Task Run()
    {
        var account = Guid.NewGuid();
        var startup = new SessionExchange("ready");
        Assert(!startup.TryComplete(Payload(new { action = "ready", profile = account })), "Startup needs its own readiness nonce.");
        Assert(!startup.TryComplete(Payload(new { action = "ready", readyRequest = startup.Id, profile = Guid.Empty })),
            "An empty profile is neither an identity nor a signed-out report.");
        Assert(!startup.TryComplete(Payload(new { action = "ready", readyRequest = startup.Id, loginRequest = "old-add", profile = account })),
            "An obsolete Add callback cannot complete startup.");
        Assert(startup.TryComplete(Payload(new { action = "ready", readyRequest = startup.Id, profile = account })), "Accept current startup readiness.");
        Assert(AccountSession.ReadProfile(await startup.Result) == account, "Startup adopts the verified identity.");

        string? previous = null;
        foreach (var operation in new[] { "stop", "load", "run" })
        {
            var stage = new SessionExchange("session-result", operation);
            Assert(stage.Operation == operation, "The same window receives the next native operation.");
            Assert(!stage.TryComplete(Payload(new { action = "session-result", request = previous, success = true })),
                "An earlier stage cannot advance the current switch.");
            Assert(!stage.TryComplete(Payload(new { action = "logout-result", request = stage.Id, success = true })),
                "A different kind of native result cannot advance a switch.");
            Assert(!stage.Result.IsCompleted, "The owner waits for a matching completion.");
            Assert(stage.TryComplete(Payload(new { action = "session-result", request = stage.Id, success = true, profile = account })),
                "Accept a matching result while the transition waits.");
            Assert(stage.TryComplete(Payload(new { action = "session-result", request = stage.Id, success = false })),
                "Accept delivery retries for the same operation while it is published.");
            Assert((await stage.Result).GetProperty("success").GetBoolean(), "A duplicate cannot overwrite the first result.");
            previous = stage.Id;
        }

        var logout = new SessionExchange("logout-result");
        Assert(!logout.TryComplete(Payload(new { action = "logout-result", request = logout.Id, success = "true" })),
            "Logout confirmation must carry a JSON boolean.");
        Assert(logout.TryComplete(Payload(new { action = "logout-result", request = logout.Id, success = (bool?)null })),
            "Accept delivery of an uncertain logout result.");
        Assert(!logout.Result.IsCompleted, "An uncertain logout cannot move to a fallback account.");
        Assert(logout.TryComplete(Payload(new { action = "logout-result", request = logout.Id, success = true })),
            "The same logout request can later confirm native sign-out.");
        Assert((await logout.Result).GetProperty("success").GetBoolean(), "Confirmed logout releases the owner to recover the window.");

        var signIn = new SessionExchange("ready");
        Assert(signIn.TryComplete(Payload(new { action = "ready", readyRequest = signIn.Id, profile = (Guid?)null })),
            "Native sign-in can report an explicitly missing profile.");
        Assert(AccountSession.ReadProfile(await signIn.Result) is null, "Native sign-in stays signed out.");
        Console.WriteLine("PASS correlated startup, in-place switch stages, logout confirmation and native sign-in");
        CheckLog();
        await CheckNativeVerification(releaseLock: true);
        await CheckNativeVerification(releaseLock: false);
        await CheckCancelResume();
        await CheckSwitchStatePublication();
    }

    private static async Task CheckNativeVerification(bool releaseLock)
    {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "hytale-verification-check-" + Guid.NewGuid().ToString("N"));
        WindowsPermissions.CreatePrivateDirectory(root);
        using var process = Process.GetCurrentProcess();
        using var lifetime = new CancellationTokenSource();
        Task? transition = null;
        try
        {
            var storage = new AccountStorage(root);
            var pending = storage.CreatePending();
            var marker = Path.Combine(root, "account.dat");
            WindowsFiles.Write(marker, [65], privateFile: true);
            var session = new AccountSession(storage);
            const BindingFlags fields = BindingFlags.Instance | BindingFlags.NonPublic;
            var type = typeof(AccountSession);
            void Set(string field, object value) => type.GetField(field, fields)!.SetValue(session, value);
            T Get<T>(string field) => (T)type.GetField(field, fields)!.GetValue(session)!;
            var command = type.GetMethod("Command", fields)!.CreateDelegate<Func<JsonElement, Task<bool>>>(session);
            var request = AccountSession.RequestId();
            Set("launcher", process);
            Set("processLifetime", lifetime);
            Set("active", pending);
            Set("holdLogin", false);
            Set("readyRequest", request);
            var profile = Guid.NewGuid();
            var readiness = Payload(new { action = "ready", readyRequest = request, profile });
            Task<bool> Add(string nonce) => command(Payload(new { action = "add", request = nonce }));

            Assert(!await Add(request), "Add waits for a verified account.");
            Assert(storage.Catalog.Stores.Count == 0 && storage.Catalog.Selected is null, "The blocked request preserves the empty catalog.");
            var log = Path.Combine(root, "hytale-accounts.log");
            const string firstFailure = "Native account verification started with Windows error 32.";
            using (var locked = File.Open(marker, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                Assert(await command(readiness), "The helper accepts the current readiness report.");
                transition = Get<Task>("transition");
                if (releaseLock)
                {
                    var deadline = Stopwatch.StartNew();
                    while (!ReadEvidence(log).Contains(firstFailure, StringComparison.Ordinal))
                    {
                        Assert(deadline.Elapsed < TimeSpan.FromSeconds(3), "The first sharing error is available in the session log.");
                        await Task.Delay(5);
                    }
                }
                Assert(!await Add(request), "Add stays blocked while the marker is locked.");
                if (!releaseLock) await transition.WaitAsync(TimeSpan.FromSeconds(5));
            }

            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            if (!releaseLock)
            {
                var evidence = File.ReadAllText(log);
                Assert(evidence.Contains(firstFailure, StringComparison.Ordinal) &&
                    evidence.Contains("Native account verification stopped with Windows error 32. First Windows error 32.", StringComparison.Ordinal),
                    "The bounded retry records the first sharing error and stops after a persistent error.");
                Assert(!await Add(request) && storage.Catalog.Stores.Count == 0 && storage.Catalog.Selected is null,
                    "A persistent sharing error leaves Add blocked and preserves the catalog.");
                Console.WriteLine("PASS bounded verification retry preserves the first sharing error");
                return;
            }

            Assert(storage.Catalog.Stores.Single().Profile == profile && storage.Catalog.Selected == pending.Folder,
                "The same readiness report verifies the account after the marker is unlocked.");
            Assert(!await Add(request), "Add rejects the obsolete readiness request.");
            {
                var secondary = storage.CreatePending();
                var secondaryProfile = Guid.NewGuid();
                var secondarySnapshot = Path.Combine(storage.Folder(secondary.Folder), "AppData", "Hytale");
                WindowsPermissions.CreatePrivateDirectory(secondarySnapshot);
                WindowsFiles.Write(Path.Combine(secondarySnapshot, "account.dat"), [66], privateFile: true);
                var savedSecondary = storage.CommitPending(secondary, secondaryProfile, "Secondary");
                storage.VerifyProfile(pending, profile, select: true);
                Assert(await command(Payload(new { action = "logout", request = Get<string>("readyRequest"), store = savedSecondary.Folder })),
                    "Logging out an inactive saved account is accepted directly.");
                transition = Get<Task>("transition");
                await transition.WaitAsync(TimeSpan.FromSeconds(5));
                Assert(storage.Catalog.Stores.Single(s => s.Folder == savedSecondary.Folder).SignedOut &&
                    !File.Exists(Path.Combine(storage.Folder(savedSecondary.Folder), "AppData", "Hytale", "account.dat")) &&
                    storage.Catalog.Selected == pending.Folder && Get<NativeStore>("active").Folder == pending.Folder &&
                    Get<bool>("verified") && WindowsFiles.Read(marker).SequenceEqual(new byte[] { 65 }),
                    "Logging out an inactive account signs it out, deletes its snapshot, and preserves the active session.");
                var reopened = new AccountStorage(root);
                Assert(reopened.Catalog.Stores.Single(s => s.Folder == savedSecondary.Folder).SignedOut &&
                    reopened.Catalog.Selected == pending.Folder,
                    "Restart preserves the inactive account logout and active selection.");
                var threw = false;
                try { storage.ClearSnapshot(pending); } catch (IOException) { threw = true; }
                Assert(threw, "ClearSnapshot refuses to clear the active account snapshot.");
            }
            Assert(await Add(Get<string>("readyRequest")), "Add accepts the verified request immediately.");
            transition = Get<Task>("transition");
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            Assert(Get<NativeStore>("login") is not null && storage.Catalog.Selected == pending.Folder,
                "Add publishes a browser request and preserves the selected account.");
            Console.WriteLine("PASS native verification recovers from the first sharing error and accepts Add with the current request");
        }
        finally
        {
            lifetime.Cancel();
            if (transition is not null) await transition;
            Directory.Delete(root, recursive: true);
        }
    }

    private static async Task CheckCancelResume()
    {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "hytale-resume-check-" + Guid.NewGuid().ToString("N"));
        WindowsPermissions.CreatePrivateDirectory(root);
        using var process = Process.GetCurrentProcess();
        using var lifetime = new CancellationTokenSource();
        Task? transition = null;
        try
        {
            var storage = new AccountStorage(root);
            var marker = Path.Combine(root, "account.dat");
            WindowsFiles.Write(marker, [65], privateFile: true);
            var initial = storage.CreatePending();
            storage.Capture(initial);
            var profile = Guid.NewGuid();
            var primary = storage.CommitPending(initial, profile, "Primary");

            var session = new AccountSession(storage);
            const BindingFlags fields = BindingFlags.Instance | BindingFlags.NonPublic;
            var type = typeof(AccountSession);
            void Set(string field, object? value) => type.GetField(field, fields)!.SetValue(session, value);
            T Get<T>(string field) => (T)type.GetField(field, fields)!.GetValue(session)!;
            var command = type.GetMethod("Command", fields)!.CreateDelegate<Func<JsonElement, Task<bool>>>(session);

            Set("launcher", process);
            Set("processLifetime", lifetime);
            Set("active", primary);
            Set("verified", true);
            Set("holdLogin", false);
            Set("readyRequest", AccountSession.RequestId());

            async Task<SessionExchange> WaitExchange(string? previousId = null)
            {
                var deadline = Stopwatch.StartNew();
                while (true)
                {
                    var current = Get<SessionExchange?>("exchange");
                    if (current is not null && current.Id != previousId) return current;
                    Assert(deadline.Elapsed < TimeSpan.FromSeconds(3), "Expected native session exchange was not published.");
                    await Task.Delay(5);
                }
            }

            // 1. Cancel fast-resume path: single resume exchange, no stop/load/run, snapshot untouched.
            var beforeReady = Get<string>("readyRequest");
            Assert(await command(Payload(new { action = "add", request = beforeReady })), "Start Add before cancel fast-resume.");
            transition = Get<Task>("transition");
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            var pendingFast = Get<NativeStore>("login");
            var snapshotPath = Path.Combine(storage.Folder(primary.Folder), "AppData", "Hytale", "account.dat");
            Assert(WindowsFiles.Read(snapshotPath).SequenceEqual(new byte[] { 65 }), "BeginAdd captured the previous account snapshot.");

            // Mutate live account.dat to prove TryResume does NOT overwrite BeginAdd's snapshot via Capture.
            WindowsFiles.Write(marker, [66], privateFile: true);
            Assert(await command(Payload(new { action = "cancel", loginRequest = pendingFast.Folder })), "Cancel triggers fast-resume recovery.");
            transition = Get<Task>("transition");
            var resumeEx = await WaitExchange();
            Assert(resumeEx.Action == "session-result" && resumeEx.Operation == "resume" && resumeEx.Expected == profile,
                "Cancel publishes a resume operation with the expected profile.");
            Assert(await command(Payload(new { action = "session-result", request = resumeEx.Id, success = true, loggedIn = true, profile, username = "Primary", resumed = true })),
                "Helper accepts fast-resume confirmation.");
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            Assert(Get<bool>("verified") && !Get<bool>("holdLogin") && Get<NativeStore?>("login") is null &&
                Get<NativeStore>("active").Folder == primary.Folder && Get<string>("readyRequest") != beforeReady &&
                !storage.IsPending(pendingFast) && !Directory.Exists(storage.Folder(pendingFast.Folder)) &&
                WindowsFiles.Read(snapshotPath).SequenceEqual(new byte[] { 65 }),
                "Fast resume verifies the current account in place, rotates readyRequest, discards pending, and preserves BeginAdd's snapshot.");

            // 2. Cancel fallback when resume returns resumed = false (diverged profile) -> stop -> load -> run.
            WindowsFiles.Write(marker, [67], privateFile: true);
            Assert(await command(Payload(new { action = "add", request = Get<string>("readyRequest") })), "Start Add before fallback cancel.");
            transition = Get<Task>("transition");
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            var pendingFallback = Get<NativeStore>("login");
            // Restore snapshot bytes to [65] to observe Restore putting them back into live account.dat.
            WindowsFiles.Write(snapshotPath, [65], privateFile: true);
            WindowsFiles.Write(marker, [68], privateFile: true);

            Assert(await command(Payload(new { action = "cancel", loginRequest = pendingFallback.Folder })), "Cancel begins recovery.");
            transition = Get<Task>("transition");
            var fallbackOps = new List<string>();
            var ex = await WaitExchange();
            fallbackOps.Add(ex.Operation!);
            Assert(ex.Operation == "resume" && ex.Expected == profile, "Cancel first attempts resume.");
            Assert(await command(Payload(new { action = "session-result", request = ex.Id, success = true, loggedIn = true, profile = Guid.NewGuid(), resumed = false })),
                "Helper accepts resumed = false and falls back to full Restore.");
            foreach (var op in new[] { "stop", "load", "run" })
            {
                ex = await WaitExchange(ex.Id);
                fallbackOps.Add(ex.Operation!);
                Assert(ex.Operation == op, $"Fallback Restore runs {op}.");
                var payload = op == "stop"
                    ? Payload(new { action = "session-result", request = ex.Id, success = true })
                    : Payload(new { action = "session-result", request = ex.Id, success = true, loggedIn = true, profile, username = "Primary" });
                Assert(await command(payload), $"Helper accepts fallback {op}.");
            }
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            Assert(fallbackOps.SequenceEqual(["resume", "stop", "load", "run"]) &&
                Get<bool>("verified") && !Get<bool>("holdLogin") && Get<NativeStore?>("login") is null &&
                Get<NativeStore>("active").Folder == primary.Folder &&
                WindowsFiles.Read(marker).SequenceEqual(new byte[] { 65 }) &&
                !storage.IsPending(pendingFallback) && !Directory.Exists(storage.Folder(pendingFallback.Folder)),
                "Diverged resume falls back to full stop/load/run Restore and restores the previous snapshot.");

            // 3. FinishAdd failure never attempts resume and goes straight to Restore (stop -> load -> run).
            Assert(await command(Payload(new { action = "add", request = Get<string>("readyRequest") })), "Start Add before FinishAdd failure.");
            transition = Get<Task>("transition");
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            var pendingFail = Get<NativeStore>("login");
            var finishFailOps = new List<string>();
            SessionExchange stopEx;
            using (var locked = File.Open(marker, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                Assert(await command(Payload(new { action = "ready", loginRequest = pendingFail.Folder, profile = Guid.NewGuid(), username = "Other" })),
                    "FinishAdd accepts browser login completion.");
                transition = Get<Task>("transition");
                stopEx = await WaitExchange();
                finishFailOps.Add(stopEx.Operation!);
                Assert(stopEx.Operation == "stop", "FinishAdd failure skips resume even when account.dat exists and goes straight to stop.");
            }
            Assert(await command(Payload(new { action = "session-result", request = stopEx.Id, success = true })), "Complete stop after FinishAdd failure.");
            ex = stopEx;
            foreach (var op in new[] { "load", "run" })
            {
                ex = await WaitExchange(ex.Id);
                finishFailOps.Add(ex.Operation!);
                Assert(ex.Operation == op, $"FinishAdd recovery runs {op}.");
                Assert(await command(Payload(new { action = "session-result", request = ex.Id, success = true, loggedIn = true, profile, username = "Primary" })),
                    $"Complete {op} after FinishAdd failure.");
            }
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            Assert(finishFailOps.SequenceEqual(["stop", "load", "run"]) &&
                Get<bool>("verified") && !Get<bool>("holdLogin") && Get<NativeStore?>("login") is null &&
                Get<NativeStore>("active").Folder == primary.Folder &&
                !storage.IsPending(pendingFail) && !Directory.Exists(storage.Folder(pendingFail.Folder)),
                "FinishAdd failure recovers via full Restore without attempting resume.");

            Console.WriteLine("PASS cancel fast-resume, diverged fallback to Restore, and FinishAdd failure skipping resume");
        }
        finally
        {
            lifetime.Cancel();
            if (transition is not null) await transition;
            Directory.Delete(root, recursive: true);
        }
    }

    private static async Task CheckSwitchStatePublication()
    {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "hytale-publish-check-" + Guid.NewGuid().ToString("N"));
        WindowsPermissions.CreatePrivateDirectory(root);
        using var process = Process.GetCurrentProcess();
        using var lifetime = new CancellationTokenSource();
        Task? transition = null;
        try
        {
            var storage = new AccountStorage(root);
            var marker = Path.Combine(root, "account.dat");
            WindowsFiles.Write(marker, [65], privateFile: true);
            var firstPending = storage.CreatePending();
            storage.Capture(firstPending);
            var profileA = Guid.NewGuid();
            var accountA = storage.CommitPending(firstPending, profileA, "Primary");

            var secondPending = storage.CreatePending();
            WindowsFiles.Write(marker, [66], privateFile: true);
            storage.Capture(secondPending);
            var profileB = Guid.NewGuid();
            var accountB = storage.CommitPending(secondPending, profileB, "Secondary");
            storage.Activate(accountA, restoreSnapshot: true);

            var session = new AccountSession(storage);
            const BindingFlags fields = BindingFlags.Instance | BindingFlags.NonPublic;
            var type = typeof(AccountSession);
            void Set(string field, object? value) => type.GetField(field, fields)!.SetValue(session, value);
            T Get<T>(string field) => (T)type.GetField(field, fields)!.GetValue(session)!;
            var command = type.GetMethod("Command", fields)!.CreateDelegate<Func<JsonElement, Task<bool>>>(session);
            var publish = type.GetMethod("Publish", fields)!.CreateDelegate<Action>(session);
            var requestMethod = type.GetMethod("Request", fields)!;

            await using var bridge = new LocalAccountBridge(command);
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
            async Task<JsonElement> ReadState()
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, bridge.Endpoint + "state");
                req.Headers.Add("Origin", LocalAccountBridge.Origin);
                req.Headers.Add("Authorization", "Bearer " + bridge.Capability);
                using var res = await http.SendAsync(req);
                res.EnsureSuccessStatusCode();
                return JsonSerializer.Deserialize<JsonElement>(await res.Content.ReadAsStringAsync());
            }

            var initialReady = AccountSession.RequestId();
            Set("bridge", bridge);
            Set("launcher", process);
            Set("processLifetime", lifetime);
            Set("active", accountA);
            Set("verified", true);
            Set("holdLogin", false);
            Set("readyRequest", initialReady);
            publish();

            var idle = await ReadState();
            Assert(!idle.GetProperty("busy").GetBoolean() &&
                idle.GetProperty("session").ValueKind == JsonValueKind.Null &&
                idle.GetProperty("readyRequest").GetString() == initialReady,
                "Idle published state exposes readyRequest with no active session exchange.");

            // Simulate an active non-ready transition (e.g. Switch/Restore) around Request("session-result", "stop").
            var dummyTransition = new TaskCompletionSource();
            Set("transition", dummyTransition.Task);
            Set("holdLogin", true);
            var stopTask = (Task<JsonElement>)requestMethod.Invoke(session, ["session-result", "stop", 5, null])!;
            var stopEx = Get<SessionExchange>("exchange");

            var duringStop = await ReadState();
            Assert(duringStop.GetProperty("busy").GetBoolean() &&
                duringStop.GetProperty("holdLogin").GetBoolean() &&
                duringStop.GetProperty("session").GetProperty("request").GetString() == stopEx.Id &&
                duringStop.GetProperty("session").GetProperty("operation").GetString() == "stop" &&
                duringStop.GetProperty("readyRequest").ValueKind == JsonValueKind.Null,
                "During a switch stage, Publish exposes the session request and hides readyRequest.");

            Assert(await command(Payload(new { action = "session-result", request = stopEx.Id, success = true })),
                "Helper accepts stop completion.");
            await stopTask;

            // Immediately after Request() finally (the Capture/Activate I/O gap), session MUST already be null
            // and readyRequest MUST remain null while transition is still active.
            var duringGap = await ReadState();
            Assert(duringGap.GetProperty("busy").GetBoolean() &&
                duringGap.GetProperty("holdLogin").GetBoolean() &&
                duringGap.GetProperty("session").ValueKind == JsonValueKind.Null &&
                duringGap.GetProperty("readyRequest").ValueKind == JsonValueKind.Null,
                "Request() finally immediately clears session in published state and keeps readyRequest hidden during I/O gaps.");

            // Startup Request("ready") during an active transition MUST still publish its readyRequest nonce,
            // and clear it immediately on completion.
            var readyTask = (Task<JsonElement>)requestMethod.Invoke(session, ["ready", null, 5, null])!;
            var readyEx = Get<SessionExchange>("exchange");
            var duringStartupReady = await ReadState();
            Assert(duringStartupReady.GetProperty("busy").GetBoolean() &&
                duringStartupReady.GetProperty("readyRequest").GetString() == readyEx.Id,
                "Startup Request(\"ready\") still publishes readyRequest while transition is active.");
            Assert(await command(Payload(new { action = "ready", readyRequest = readyEx.Id, profile = profileA })),
                "Helper accepts startup readiness.");
            await readyTask;
            var afterStartupReady = await ReadState();
            Assert(afterStartupReady.GetProperty("readyRequest").ValueKind == JsonValueKind.Null,
                "Startup Request(\"ready\") clears readyRequest in published state on completion.");

            dummyTransition.SetResult();
            Set("transition", null);
            Set("holdLogin", false);
            Set("readyRequest", initialReady);
            publish();

            // Full end-to-end Switch publishes null readyRequest throughout and restores a new readyRequest once idle.
            Assert(await command(Payload(new { action = "select", request = initialReady, store = accountB.Folder })),
                "Switch command accepted.");
            transition = Get<Task>("transition");
            string? prevId = null;
            foreach (var op in new[] { "stop", "load", "run" })
            {
                var deadline = Stopwatch.StartNew();
                SessionExchange? cur;
                while ((cur = Get<SessionExchange?>("exchange")) is null || cur.Id == prevId)
                {
                    Assert(deadline.Elapsed < TimeSpan.FromSeconds(3), $"Expected {op} exchange.");
                    await Task.Delay(5);
                }
                prevId = cur.Id;
                var st = await ReadState();
                Assert(st.GetProperty("readyRequest").ValueKind == JsonValueKind.Null,
                    $"readyRequest stays hidden during switch {op}.");
                var payload = op == "stop"
                    ? Payload(new { action = "session-result", request = cur.Id, success = true })
                    : Payload(new { action = "session-result", request = cur.Id, success = true, loggedIn = true, profile = profileB, username = "Secondary" });
                Assert(await command(payload), $"Helper accepts switch {op}.");
            }
            await transition.WaitAsync(TimeSpan.FromSeconds(5));
            var finalState = await ReadState();
            Assert(!finalState.GetProperty("busy").GetBoolean() &&
                finalState.GetProperty("session").ValueKind == JsonValueKind.Null &&
                finalState.GetProperty("active").GetString() == accountB.Folder &&
                finalState.GetProperty("readyRequest").ValueKind == JsonValueKind.String &&
                finalState.GetProperty("readyRequest").GetString() != initialReady,
                "Completed switch publishes idle state with rotated readyRequest.");

            Console.WriteLine("PASS Request() finally immediately publishes cleared session and hides readyRequest across switch I/O gaps");
        }
        finally
        {
            lifetime.Cancel();
            if (transition is not null) await transition;
            Directory.Delete(root, recursive: true);
        }
    }

    private static string ReadEvidence(string path)
    {
        if (!File.Exists(path)) return "";
        using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var reader = new StreamReader(file);
        return reader.ReadToEnd();
    }

    private static void CheckLog()
    {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "hytale-session-check-" + Guid.NewGuid().ToString("N"));
        WindowsPermissions.CreatePrivateDirectory(root);
        var log = Path.Combine(root, "hytale-accounts.log");
        try
        {
            AccountSession.WriteLog(root, "Startup verified.");
            var entry = File.ReadAllText(log);
            Assert(DateTimeOffset.TryParse(entry.Split(' ')[0], out _) && entry.EndsWith(" Startup verified." + Environment.NewLine),
                "The private session log records the timestamp and status.");
            using (var locked = File.Open(log, FileMode.Open, FileAccess.Read, FileShare.Read))
                AccountSession.WriteLog(root, "Locked status.");
            Assert(File.ReadAllText(log) == entry, "A locked log cannot interrupt a session or replace its existing entry.");
            AccountSession.WriteLog(root, "Closed.");
            var entries = File.ReadAllText(log);
            Assert(entries.StartsWith(entry, StringComparison.Ordinal) && entries.EndsWith(" Closed." + Environment.NewLine),
                "Logging appends after the file becomes writable.");
            Console.WriteLine("PASS timestamped private session log and locked-file recovery");
        }
        finally
        {
            File.Delete(log);
            Directory.Delete(root);
        }
    }

    private static JsonElement Payload(object value) => JsonSerializer.SerializeToElement(value);

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
