# Retries, Caching, and Timeouts

Within each super-step of **The Super-Step Loop**, `Pregel` isolates task-level fault tolerance and write memoization around individual `PregelExecutableTask` runs rather than restarting the entire step. `PregelLoop.match_cached_writes` (`libs/langgraph/langgraph/pregel/_loop.py`) short-circuits tasks with cached outputs before scheduling, while `run_with_retry` and `arun_with_retry` (`libs/langgraph/langgraph/pregel/_retry.py`) enforce retries and async timeouts per attempt without leaking partial writes or misaligned interrupt counters.

## Conceptual Model

Before `PregelRunner` dispatches prepared tasks, `PregelLoop` resolves cache hits directly into `task.writes` so only uncached tasks enter the retry and timeout wrapper. Unrecovered node exceptions either route to a compiled `error_handler` fallback task in the same super-step or abort the run.

```mermaid
flowchart TD
    T["Prepared PregelExecutableTask"] --> C{"match_cached_writes()"}
    C -->|"Hit"| W["Populate task.writes"]
    C -->|"Miss"| A["arun_with_retry() / run_with_retry()"]
    A --> S["Clear task.writes + _TimedAttemptScope"]
    S -->|"Success"| P["put_writes() + BaseCache.set()"]
    S -->|"GraphBubbleUp"| B["Propagate Interrupt / Control"]
    S -->|"Matching RetryPolicy"| R["Backoff + Reset Interrupt Counter"]
    R --> S
    S -->|"Unrecovered Error"| E["schedule_error_handler() or Panic"]
```

## Core Mechanism

Policy configuration attaches per node via `StateGraph.add_node` or graph-wide via `StateGraph.set_node_defaults` (**Graph to Pregel Compilation**), while the backing `BaseCache` instance attaches at `compile(cache=...)`. At compile time, `retry_policy` and `timeout` defaults propagate to both regular nodes and synthetic error-handler nodes (`__error_handler__*` and `__default_error_handler__`), whereas `cache_policy` and `error_handler` defaults apply exclusively to regular nodes.

`PregelRunner` invokes only tasks with empty `task.writes` after `match_cached_writes` and **Interrupts, Replay, and Resume** pending-write reapplication. Timed async invocations wrap each attempt in `_arun_with_timeout`, while `Pregel.step_timeout` bounds the outer super-step wait across `PregelRunner.tick` and `atick`.

```python
from langgraph.cache.memory import InMemoryCache
from langgraph.errors import NodeError
from langgraph.graph import START, StateGraph
from langgraph.runtime import Runtime
from langgraph.types import CachePolicy, Command, RetryPolicy, TimeoutPolicy

async def fetch_data(state: State, runtime: Runtime) -> dict:
    runtime.heartbeat()  # (1)!
    return {"payload": await fetch(state["query"]), "try": runtime.execution_info.node_attempt}

def recover(state: State, error: NodeError) -> Command:
    return Command(update={"payload": f"fallback:{error.node}"})  # (2)!

builder = StateGraph(State)
builder.add_node(
    "fetch",
    fetch_data,
    retry_policy=RetryPolicy(max_attempts=3, initial_interval=0.5),  # (3)!
    cache_policy=CachePolicy(ttl=300),
    timeout=TimeoutPolicy(run_timeout=10.0, idle_timeout=2.0, refresh_on="heartbeat"),  # (4)!
    error_handler=recover,
)
builder.add_edge(START, "fetch")
graph = builder.compile(cache=InMemoryCache())
```

1. `_TimedAttemptScope.wrap_config` binds `Runtime.heartbeat` to `scope.touch()` (`pregel/_retry.py`), while `ExecutionInfo.node_attempt` (**Architecture Overview**) tracks the 1-indexed attempt counter across retries.
2. When all retry attempts fail, `PregelLoop.schedule_error_handler` (`pregel/_loop.py`) dispatches a synthetic `__error_handler__fetch` task prepared by `prepare_node_error_handler_task` (`pregel/_algo.py`) with `NodeError(node, error)` injected.
3. `RetryPolicy` filters exceptions via `default_retry_on` (`_internal/_retry.py`), retrying `ConnectionError`, `httpx`/`requests` 5xx responses, and unlisted `Exception` subclasses (including `NodeTimeoutError`) while rejecting 4xx responses, other `OSError` types, and standard programming errors (`ValueError`, `TypeError`, `RuntimeError`).
4. `TimeoutPolicy` is enforced exclusively on async tasks via `_arun_with_timeout` (`pregel/_retry.py`); configuring `timeout` on a synchronous target raises `ValueError` via `sync_timeout_unsupported` (`_internal/_timeout.py`).

| Mechanism | Primary Symbols | Owning Module | Runtime Semantics |
| :--- | :--- | :--- | :--- |
| Write caching | `CachePolicy`, `CacheKey`, `match_cached_writes`, `_cacheable` | `types.py`, `pregel/_loop.py` | Hashes frozen inputs with `xxh3_128_hexdigest` under `CACHE_NS_WRITES`; skips caching if writes contain `INTERRUPT` or `ERROR`. |
| Cache storage | `BaseCache`, `InMemoryCache` | `libs/checkpoint/langgraph/cache/` | Stores `(writes, ttl)` entries serialized with `JsonPlusSerializer(pickle_fallback=False)` under `(ns, key)`. |
| Task retries | `RetryPolicy`, `run_with_retry`, `arun_with_retry` | `types.py`, `pregel/_retry.py` | Clears `task.writes`, increments `node_attempt`, sleeps with exponential backoff and optional jitter, and resets the scratchpad interrupt counter. |
| Control & cancellation | `GraphBubbleUp`, `NodeCancelledError` | `errors.py`, `pregel/_retry.py` | Re-raises `GraphBubbleUp` immediately without retry; converts node-raised `asyncio.CancelledError` (`cancelling() == 0`) into `NodeCancelledError`. |
| Attempt timeouts | `TimeoutPolicy`, `_arun_with_timeout`, `NodeTimeoutError` | `types.py`, `pregel/_retry.py`, `errors.py` | Races async task execution against `run_timeout` and `idle_timeout` watchdogs; raises `NodeTimeoutError` (not an `OSError`, so retryable). |
| Fallback error handlers | `NodeError`, `schedule_error_handler`, `prepare_node_error_handler_task` | `errors.py`, `pregel/_loop.py`, `pregel/_algo.py` | Persists `(ERROR, exc)` and `(ERROR_SOURCE_NODE, name)` in **Checkpointing and Persistence**, then schedules `__error_handler__<node>` or `__default_error_handler__` in-step. |
| Super-step deadline | `Pregel.step_timeout`, `PregelRunner.atick` | `pregel/main.py`, `pregel/_runner.py` | Caps total wall-clock wait across concurrent futures in a super-step, cancelling in-flight tasks on expiration. |

## Under the Hood

??? info "Under the hood: Deterministic cache keys and _cacheable filtering"
    During task preparation in `libs/langgraph/langgraph/pregel/_algo.py`, `prepare_single_task` and its PUSH counterparts construct a `CacheKey` under namespace `(CACHE_NS_WRITES, identifier, node_name)` (omitting `node_name` for functional `Call` tasks) and hash `cache_policy.key_func` output with `xxh3_128_hexdigest`. The default key generator (`libs/langgraph/langgraph/_internal/_cache.py::default_cache_key`) recursively normalizes mappings and sequences via `_freeze` (`depth=10`) and serializes the frozen arguments with pickle protocol 5.

    ```python
    def _cacheable(writes: WritesT) -> bool:
        return not any(c in (INTERRUPT, ERROR) for c, _ in writes)  # (1)!

    def match_cached_writes(self) -> Sequence[PregelExecutableTask]:
        if self.cache is None:
            return ()
        matched: list[PregelExecutableTask] = []
        if cached := {(t.cache_key.ns, t.cache_key.key): t for t in self.tasks.values() if t.cache_key and not t.writes}:
            for key, values in self.cache.get(tuple(cached)).items():  # (2)!
                task = cached[key]
                task.writes.extend(values)
                matched.append(task)
        return matched
    ```

    1. `pregel/_loop.py::_cacheable` prevents `put_writes` from caching incomplete or failed outputs (`INTERRUPT` or `ERROR`) in `BaseCache`.
    2. `SyncPregelLoop.match_cached_writes` and `AsyncPregelLoop.amatch_cached_writes` (`libs/langgraph/langgraph/pregel/_loop.py`) populate `task.writes` before `PregelRunner` dispatch (and on dynamic PUSH or error-handler tasks) so cached tasks bypass execution.

??? info "Under the hood: Per-attempt write clearing, scratchpad resets, and cancellation"
    ```python
    try:
        task.writes.clear()  # (1)!
        # ... invoke task.proc or await _arun_with_timeout(...) ...
    except GraphBubbleUp:
        _finish_timed_attempt(config, attempt_ctx)
        raise
    except asyncio.CancelledError as exc:
        if _is_user_raised_cancelled():  # (2)!
            _finish_timed_attempt(config, attempt_ctx, exc)
            raise NodeCancelledError(task.name) from exc
        _finish_timed_attempt(config, attempt_ctx, exc)
        raise
    ```

    1. Clearing `task.writes` before each attempt in `libs/langgraph/langgraph/pregel/_retry.py` prevents partial channel or **Send and Command** writes from a failed attempt from leaking into the super-step commit. After sleeping for `min(max_interval, initial_interval * backoff_factor ** (attempts - 1))` (plus `random.uniform(0, 1)` when `jitter=True`), the retry loop sets `CONFIG_KEY_RESUMING: True` and calls `_reset_interrupt_counter` so re-executed `interrupt()` calls (**Interrupts, Replay, and Resume**) realign with resolved resume slots.
    2. `_is_user_raised_cancelled` inspects `asyncio.current_task().cancelling() == 0` to distinguish an `asyncio.CancelledError` raised inside node code (converted to `NodeCancelledError`) from framework-initiated sibling cancellation. When retries exhaust on a node with an `error_handler`, `PregelRunner.commit` (`pregel/_runner.py`) records `ERROR` and `ERROR_SOURCE_NODE` so `PregelLoop._resume_error_handlers_if_applicable` skips re-running the failed node on resume.

??? info "Under the hood: _TimedAttemptScope write locking and idle progress signals"
    `libs/langgraph/langgraph/pregel/_retry.py::_arun_with_timeout` wraps the task's `RunnableConfig` in `_TimedAttemptScope` and races the background node task against `asyncio` watchdogs for `run_timeout` and `idle_timeout`. Under `refresh_on="auto"`, `_TimedAttemptScope` resets its monotonic `_last_progress` timestamp on `CONFIG_KEY_SEND` writes, `CONFIG_KEY_STREAM` and `Runtime.stream_writer` emissions (**Streaming**), dynamic `CONFIG_KEY_CALL` child tasks, explicit `Runtime.heartbeat()` calls, and inline LangChain callbacks captured by `_IdleProgressCallbackHandler`.

    Under `refresh_on="heartbeat"`, only explicit `Runtime.heartbeat()` calls refresh the idle clock while `run_timeout` remains an unrefreshable wall-clock cap. When a watchdog raises `TimeoutError`, `_arun_with_timeout` calls `scope.close()` under a `threading.Lock`—blocking abandoned background work from appending post-timeout writes through `CONFIG_KEY_SEND`—clears `task.writes`, cancels the task, and raises `NodeTimeoutError`.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Retries, Caching, and Timeouts — Internals](internals.md) for the complete symbol-to-file source map across `pregel/_retry.py`, `pregel/_loop.py`, and `langgraph.cache`, internal dataclass layouts and write-isolation invariants, and the step-by-step execution call graph.
