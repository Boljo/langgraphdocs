# Retries, Caching, and Timeouts — Internals

[← Retries, Caching, and Timeouts](index.md)

Task-level retries, write caching, async timeout watchdogs, and fallback error handlers span `libs/langgraph/langgraph/types.py`, `errors.py`, `pregel/` (`_retry.py`, `_loop.py`, `_algo.py`, `_runner.py`, `_utils.py`), `_internal/` (`_retry.py`, `_cache.py`, `_timeout.py`), and `libs/checkpoint/langgraph/cache/`. `ParentCommand` namespace rewriting inside `pregel/_retry.py` belongs to **Subgraphs**, while external cache drivers implement `BaseCache` without changing `Pregel` scheduling.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `RetryPolicy`, `TimeoutPolicy`, `CachePolicy`, `CacheKey` | `libs/langgraph/langgraph/types.py` | Immutable policy descriptors and `(ns, key, ttl)` write-cache coordinates bound to `PregelExecutableTask`. |
| `default_retry_on` | `libs/langgraph/langgraph/_internal/_retry.py` | Default retry predicate allowing `ConnectionError`, `httpx`/`requests` 5xx responses, and unlisted `Exception` subclasses while rejecting 4xx responses, other `OSError` types, and standard programming errors. |
| `default_cache_key`, `_freeze` | `libs/langgraph/langgraph/_internal/_cache.py` | Recursive container canonicalizer (`depth=10`) and pickle protocol 5 serializer generating deterministic cache-key bytes. |
| `coerce_timeout_policy`, `sync_timeout_unsupported` | `libs/langgraph/langgraph/_internal/_timeout.py` | Positive-second `TimeoutPolicy` normalization and `ValueError` builder rejecting timeouts on synchronous runnables. |
| `NodeTimeoutError`, `NodeCancelledError`, `NodeError` | `libs/langgraph/langgraph/errors.py` | Retryable watchdog timeout exception, node-raised cancellation wrapper, and injected failure context for fallback handlers. |
| `run_with_retry`, `arun_with_retry` | `libs/langgraph/langgraph/pregel/_retry.py` | Per-task attempt loops clearing `task.writes`, advancing `ExecutionInfo.node_attempt`, applying backoff, and resetting interrupt counters. |
| `_arun_with_timeout`, `_TimedAttemptScope`, `_IdleProgressCallbackHandler` | `libs/langgraph/langgraph/pregel/_retry.py` | Async `run_timeout` and `idle_timeout` watchdog race, post-timeout write lock, and inline callback activity monitor. |
| `_cacheable`, `SyncPregelLoop.match_cached_writes`, `AsyncPregelLoop.amatch_cached_writes` | `libs/langgraph/langgraph/pregel/_loop.py` | Pre-execution cache lookup hydrating `task.writes` and post-commit filter excluding `INTERRUPT` and `ERROR` writes from `BaseCache`. |
| `SyncPregelLoop.schedule_error_handler`, `AsyncPregelLoop.aschedule_error_handler` | `libs/langgraph/langgraph/pregel/_loop.py` | Drains `ERROR_SOURCE_NODE` write futures for durability and registers fallback tasks on `PregelLoop.tasks`. |
| `prepare_single_task`, `prepare_node_error_handler_task` | `libs/langgraph/langgraph/pregel/_algo.py` | Derives `CACHE_NS_WRITES` `CacheKey` digests during task planning and constructs PUSH fallback tasks carrying `CONFIG_KEY_NODE_ERROR`. |
| `PregelRunner.tick`, `PregelRunner.atick`, `PregelRunner.commit` | `libs/langgraph/langgraph/pregel/_runner.py` | Executes uncached tasks, enforces super-step `step_timeout`, records `ERROR` and `ERROR_SOURCE_NODE` writes, and dispatches fallback handler tasks. |
| `BaseCache`, `InMemoryCache` | `libs/checkpoint/langgraph/cache/base/__init__.py`, `libs/checkpoint/langgraph/cache/memory/__init__.py` | Abstract `(Namespace, key)` write-cache contract (`JsonPlusSerializer(pickle_fallback=False)`) and `RLock`-guarded UTC expiry store. |

## Data Structures, Types, and Invariants

`PregelExecutableTask` (`libs/langgraph/langgraph/types.py`) carries resolved `retry_policy: Sequence[RetryPolicy]`, `cache_key: CacheKey | None`, and `timeout: TimeoutPolicy | None` fields computed during task preparation in `pregel/_algo.py`.

```python
_DC_KWARGS = {"kw_only": True, "slots": True, "frozen": True}

class RetryPolicy(NamedTuple):
    initial_interval: float = 0.5
    backoff_factor: float = 2.0
    max_interval: float = 128.0
    max_attempts: int = 3  # (1)!
    jitter: bool = True
    retry_on: type[Exception] | Sequence[type[Exception]] | Callable[[Exception], bool] = default_retry_on

@dataclass(**_DC_KWARGS)
class TimeoutPolicy:
    run_timeout: float | timedelta | None = None
    idle_timeout: float | timedelta | None = None
    refresh_on: Literal["auto", "heartbeat"] = "auto"  # (2)!

@dataclass(**_DC_KWARGS)
class CachePolicy(Generic[KeyFuncT]):
    key_func: KeyFuncT = default_cache_key
    ttl: int | None = None

class CacheKey(NamedTuple):
    ns: tuple[str, ...]  # (3)!
    key: str
    ttl: int | None
```

1. `max_attempts` includes the first call; `run_with_retry` increments `attempts` on failure and re-raises when `attempts >= matching_policy.max_attempts`.
2. `TimeoutPolicy.coerce()` normalizes positive `float | timedelta` values to seconds and returns `None` when both timeout fields are unset.
3. `_algo.py` sets `ns` to `(CACHE_NS_WRITES, identifier(proc) or "__dynamic__", node_name)` (omitting `node_name` in `prepare_push_task_functional`) and hashes `key_func` output with `xxh3_128_hexdigest`.

For async tasks with a `TimeoutPolicy`, `pregel/_retry.py::_TimedAttemptScope` wraps `RunnableConfig` to record progress and block late writes after timeout cancellation.

```python
class _TimedAttemptScope:
    __slots__ = (
        "__weakref__", "_active", "_last_progress", "_last_progress_emit",
        "_lock", "_on_progress", "_progress_min_interval", "_refresh_on",
    )

    def close(self) -> None:
        with self._lock:  # (1)!
            self._active = False

    def _guard_send(
        self, send: Callable[[Sequence[tuple[str, Any]]], None]
    ) -> Callable[[Sequence[tuple[str, Any]]], None]:
        def guarded_send(writes: Sequence[tuple[str, Any]]) -> None:
            with self._lock:
                if self._active:  # (2)!
                    if writes and self._refresh_on == "auto":
                        self._last_progress = time.monotonic()
                    send(writes)

        return guarded_send
```

1. `close()` acquires `self._lock` before setting `self._active = False`, serializing timeout cutoff against concurrent writes.
2. `guarded_send` drops `CONFIG_KEY_SEND` writes arriving after `close()` so cancelled tasks cannot mutate `task.writes` past a timeout.

These types enforce five task-execution invariants across `pregel/_retry.py`, `_loop.py`, and `_runner.py`:

- **Terminal-Write Cache Exclusion**: `_loop.py::_cacheable` requires `not any(c in (INTERRUPT, ERROR) for c, _ in writes)` before `put_writes` calls `cache.set` / `cache.aset`, preventing suspended or failed tasks from replaying as cached completions.
- **Control-Flow Exception Bypass and Scratchpad Reset**: `run_with_retry` and `arun_with_retry` intercept `ParentCommand` (applying local-graph commands or bubbling parent-targeted commands) and re-raise `GraphBubbleUp` (`GraphInterrupt`, `GraphDrained`) before `except Exception`. Each retry clears `task.writes`, patches `CONFIG_KEY_RESUMING: True`, and calls `_reset_interrupt_counter` to realign **Interrupts, Replay, and Resume** slots.
- **Retryable `NodeTimeoutError` Inheritance**: `errors.py::NodeTimeoutError` subclasses `Exception` rather than `TimeoutError` (`OSError`). Because `_internal/_retry.py::default_retry_on` rejects `OSError`, `ValueError`, `TypeError`, `LookupError`, and `RuntimeError`, watchdog timeouts remain retryable by default without retrying local OS failures.
- **Async-Only Task Timeouts vs. `step_timeout`**: `_utils.py::validate_timeout_supported` and `run_with_retry` reject `TimeoutPolicy` on sync nodes via `sync_timeout_unsupported` because Python worker threads cannot be cancelled mid-call. Conversely, `Pregel.step_timeout` bounds an entire `PregelRunner.tick` / `atick` wait loop and raises `TimeoutError` (`asyncio.TimeoutError` in async mode) via `_panic_or_proceed`.
- **Single-Hop Fallback Handler Guard**: `PregelRunner._should_route_to_error_handler` returns `False` when `task.name` is in `self.error_handler_nodes` (**Graph to Pregel Compilation**), preventing recursive fallback loops.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant M as "Pregel.astream"
    participant L as "AsyncPregelLoop"
    participant C as "BaseCache"
    participant R as "PregelRunner.atick"
    participant W as "arun_with_retry"
    participant T as "_arun_with_timeout"

    M->>L: "amatch_cached_writes()"
    L->>C: "aget(keys)"
    M->>L: "put_writes(id, writes, cached=True)"
    M->>R: "atick(tasks without writes)"
    R->>W: "arun_with_retry(task, retry_policy)"
    W->>T: "_arun_with_timeout(task, timeout)"
    T-->>W: "result or NodeTimeoutError"
    R->>L: "commit(task, exc) -> put_writes()"
    L->>C: "aset(writes, ttl) if _cacheable"
    R->>L: "aschedule_error_handler(task, exc)"
```

1. **Cache-Key Derivation** (`pregel/_algo.py::prepare_single_task`): During **The Super-Step Loop** planning phase, `prepare_single_task` (and its PUSH counterparts) hashes `cache_policy.key_func` bytes with `xxh3_128_hexdigest` into `CacheKey`.
2. **Pre-Runner Cache Hydration** (`pregel/_loop.py::SyncPregelLoop.match_cached_writes`, `AsyncPregelLoop.amatch_cached_writes`): After `loop.tick()`, `Pregel.stream` / `astream` queries `BaseCache.get` / `aget` for tasks with a `cache_key` and empty `task.writes`. Hits populate `task.writes`, call `loop.put_writes(task.id, task.writes, cached=True)`, and bypass `PregelRunner`.
3. **Attempt Initialization** (`pregel/_retry.py::run_with_retry`, `arun_with_retry`): The wrapper stamps `node_first_attempt_time` onto `Runtime.execution_info` (**Architecture Overview**), sets `ExecutionInfo.node_attempt` to `attempts + 1`, and clears `task.writes` before invoking `task.proc`.
4. **Scoped Watchdog Race** (`pregel/_retry.py::_arun_with_timeout`): For async tasks with `task.timeout`, `_arun_with_timeout` wraps `config` in `_TimedAttemptScope` and races the task against `_run_timeout_watchdog` and `scope.wait_for_idle_timeout` via `asyncio.wait(..., return_when=asyncio.FIRST_COMPLETED)`. On expiry, it closes the scope, clears `task.writes`, drains cancellation via `_drain_cancelled`, and raises `NodeTimeoutError(kind="idle" | "run")`.
5. **Backoff and Retry Matching** (`pregel/_retry.py::_should_retry_on`): Standard `Exception` failures test `task.retry_policy` entries in order. On a match with `attempts < max_attempts`, the loop sleeps `min(max_interval, initial_interval * (backoff_factor ** (attempts - 1)))` (plus `random.uniform(0, 1)` if `jitter=True`), sets `CONFIG_KEY_RESUMING: True`, and calls `_reset_interrupt_counter`.
6. **Commit and Cache Persistence** (`pregel/_runner.py::PregelRunner.commit`, `pregel/_loop.py::SyncPregelLoop.put_writes`): `commit` appends `(NO_WRITES, None)` when no non-control writes occurred, or `(ERROR, exception)` (plus `(ERROR_SOURCE_NODE, task.name)` if error-handled) on failure, then invokes `loop.put_writes`. Uncached completions with a `cache_key` satisfying `_cacheable(writes)` submit `cache.set` / `cache.aset` on the background executor.
7. **Fallback Handler Scheduling** (`pregel/_loop.py::SyncPregelLoop.schedule_error_handler`, `pregel/_algo.py::prepare_node_error_handler_task`): Unrecovered non-`GraphBubbleUp` failures on nodes in `node_error_handler_map` add `id(exc)` to `_handled_exception_ids` (suppressing sibling cancellation) and await `_error_handler_write_futs`. The loop prepares a PUSH task injecting `NodeError` under `CONFIG_KEY_NODE_ERROR`, checks `match_cached_writes`, and returns the task for `PregelRunner` to submit into `FuturesDict` in-step.

??? info "Under the hood: Distinguishing node-raised CancelledError from sibling cancellation"
    `asyncio.CancelledError` inherits from `BaseException`, and `PregelRunner` cancels sibling tasks via `fut.cancel()` when an unhandled peer fails, incrementing `asyncio.Task.cancelling()` on the target task. When a node body raises `asyncio.CancelledError()` directly, `current.cancelling() == 0`; `pregel/_retry.py::arun_with_retry` converts that case into `NodeCancelledError` (and `run_with_retry` converts any `CancelledError` unconditionally because synchronous tasks have no asyncio cancellation context) so the runner records an error instead of treating the future as silent teardown.

    ```python
    def _is_user_raised_cancelled() -> bool:
        current = asyncio.current_task()
        if current is None:
            return False
        return current.cancelling() == 0  # (1)!

    # Inside arun_with_retry (libs/langgraph/langgraph/pregel/_retry.py):
    except asyncio.CancelledError as exc:
        if _is_user_raised_cancelled():
            _finish_timed_attempt(config, attempt_ctx, exc)
            raise NodeCancelledError(task.name) from exc  # (2)!
        _finish_timed_attempt(config, attempt_ctx, exc)
        raise
    ```

    1. Framework-initiated `task.cancel()` increments the internal cancellation counter before delivering `CancelledError`, whereas an explicit `raise asyncio.CancelledError()` inside node code leaves `cancelling() == 0`.
    2. Wrapping as `NodeCancelledError(Exception)` routes the failure through `PregelRunner.commit` (`ERROR` write) rather than silent future cancellation, though `CancelledError` still bypasses the `except Exception` retry loop on that attempt.

??? info "Under the hood: Idle-timeout progress signals and weakref callback isolation"
    In `libs/langgraph/langgraph/pregel/_retry.py`, `_TimedAttemptScope.wrap_config` patches `CONFIG_KEY_SEND`, `CONFIG_KEY_STREAM` (**Streaming**), `CONFIG_KEY_CALL` (in-step child task calls), and `Runtime.stream_writer`. Under `refresh_on="auto"`, any write, stream emission, child task call, `astream` chunk, `Runtime.heartbeat()`, or LangChain callback event routed through `_IdleProgressCallbackHandler` (`run_inline = True`) updates `self._last_progress = time.monotonic()`. `_IdleProgressCallbackHandler` holds `weakref.ref(scope)` so child callback managers outliving the attempt cannot retain the scope, while `refresh_on="heartbeat"` omits the callback handler and refreshes `_last_progress` exclusively on `Runtime.heartbeat()`.

    ```python
    async def wait_for_idle_timeout(self, idle_timeout_s: float) -> None:
        while True:
            with self._lock:
                if not self._active:
                    return
                remaining = self._last_progress + idle_timeout_s - time.monotonic()  # (1)!
            if remaining <= 0:
                raise TimeoutError  # (2)!
            await asyncio.sleep(remaining)
    ```

    1. Each wakeup recomputes the remaining idle window from `self._last_progress` rather than cancelling and recreating timer tasks on high-frequency token callbacks.
    2. Raising `TimeoutError` from the watchdog task (never from `task.proc` itself) signals `_arun_with_timeout` to convert the failure into `NodeTimeoutError(kind="idle")`.

??? info "Under the hood: Cache lookup filtering and resumed ERROR_SOURCE_NODE recovery"
    `SyncPregelLoop.match_cached_writes` and `AsyncPregelLoop.amatch_cached_writes` (`libs/langgraph/langgraph/pregel/_loop.py`) only query `BaseCache` for tasks where `t.cache_key and not t.writes`, preserving writes already restored during **Checkpointing and Persistence** resume. When a super-step suspends after one task has already routed to an error handler, `_reapply_writes_to_succeeded_nodes` skips `ERROR` and `ERROR_SOURCE_NODE` writes on resume; `PregelLoop._resume_error_handlers_if_applicable` then scans `checkpoint_pending_writes` for `ERROR_SOURCE_NODE`, appends `(ERROR, error)` to the original task's `writes` so the runner skips re-running it, and re-schedules the fallback task via `prepare_node_error_handler_task`.

    ```python
    def match_cached_writes(self) -> Sequence[PregelExecutableTask]:
        if self.cache is None:
            return ()
        matched: list[PregelExecutableTask] = []
        if cached := {
            (t.cache_key.ns, t.cache_key.key): t
            for t in self.tasks.values()
            if t.cache_key and not t.writes  # (1)!
        }:
            for key, values in self.cache.get(tuple(cached)).items():
                task = cached[key]
                task.writes.extend(values)  # (2)!
                matched.append(task)
        return matched
    ```

    1. Tasks that already had writes reapplied from `checkpoint_pending_writes` are skipped without querying `self.cache`.
    2. Extending `task.writes` before `PregelRunner.tick` satisfies `[t for t in loop.tasks.values() if not t.writes]`, bypassing node execution while `output_writes(..., cached=True)` still streams `updates` events.
