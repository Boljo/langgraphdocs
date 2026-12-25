# Functional API — Internals

[← Functional API](index.md)

`libs/langgraph/langgraph/func/__init__.py` and `libs/langgraph/langgraph/pregel/_call.py`
compile imperative `@entrypoint` and `@task` functions directly onto `Pregel` without a
`StateGraph` builder. In-step dynamic `Call` task preparation, live `FuturesDict`
scheduling, and checkpointed `RETURN` replay span
`libs/langgraph/langgraph/pregel/_runner.py`, `_algo.py`, `_loop.py`, and `_io.py`.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `entrypoint` / `entrypoint.final` | `libs/langgraph/langgraph/func/__init__.py` | Compiles a sync or async callable into a 1-node, 3-channel `Pregel` instance and splits caller return values (`END`) from saved thread state (`PREVIOUS`). |
| `task` / `_TaskFunction` | `libs/langgraph/langgraph/func/__init__.py` | Wraps a callable with `RetryPolicy`, `CachePolicy`, and async `TimeoutPolicy` metadata; calls delegate to `_call_with_options` and return `SyncAsyncFuture`. |
| `call` / `_call_with_options` | `libs/langgraph/langgraph/pregel/_call.py` | Reads `CONFIG_KEY_CALL` (`__pregel_call`) from the active `RunnableConfig` to submit a dynamic `Call` task to `PregelRunner`. |
| `SyncAsyncFuture` | `libs/langgraph/langgraph/pregel/_call.py` | Subclasses `concurrent.futures.Future` with `__await__` so `@task` invocations satisfy both sync `.result()` and async `await` type signatures. |
| `get_runnable_for_entrypoint` | `libs/langgraph/langgraph/pregel/_call.py` | Wraps the entrypoint function in a non-traced `RunnableCallable` (bridging sync callables via `run_in_executor`) and caches importable functions in `CACHE`. |
| `get_runnable_for_task` | `libs/langgraph/langgraph/pregel/_call.py` | Wraps a task callable (`explode_args=True`) in a `RunnableSeq` terminating with `ChannelWrite([ChannelWriteEntry(RETURN)])`. |
| `Call` | `libs/langgraph/langgraph/pregel/_algo.py` | Slotted container holding `func`, `(args, kwargs)` input tuple, `retry_policy`, `cache_policy`, `callbacks`, and `timeout` for an in-step PUSH task. |
| `prepare_push_task_functional` | `libs/langgraph/langgraph/pregel/_algo.py` | Constructs a `PregelExecutableTask` from `(PUSH, parent_path, idx, parent_id, Call)` with an `xxh3_128_hexdigest` `task_id` and `(*task_path[:3], True)` path tuple. |
| `PregelLoop.accept_push` / `AsyncPregelLoop.aaccept_push` | `libs/langgraph/langgraph/pregel/_loop.py` | Registers an in-step `Call` task in `loop.tasks`, reapplies succeeded `PendingWrite` outputs on resume, and resolves `BaseCache` hits. |
| `_call` / `_acall` / `_acall_impl` | `libs/langgraph/langgraph/pregel/_runner.py` | Draws `scratchpad.call_counter()`, short-circuits pre-populated `RETURN`/`ERROR` writes, or submits `next_task` into `FuturesDict` behind `chain_future`. |

## Data Structures, Types, and Invariants

`entrypoint.__call__` rejects generator functions, reflects the first parameter and
optional `entrypoint.final[R, S]` return annotation, and wires a single `PregelNode`
over three **Channels**. Task callables bypass graph channels, packaging arguments in
`Call` descriptors whose `RunnableSeq` writes solely to the virtual `RETURN` key.

```python
def _pluck_return_value(value: Any) -> Any:
    return value.value if isinstance(value, entrypoint.final) else value  # (1)!
def _pluck_save_value(value: Any) -> Any:
    return value.save if isinstance(value, entrypoint.final) else value
# ...
graph: Pregel[Any, ContextT, Any, Any] = Pregel(
    nodes={func.__name__: PregelNode(
        bound=bound, triggers=[START], channels=START, timeout=self.timeout,  # (2)!
        writers=[ChannelWrite([
            ChannelWriteEntry(END, mapper=_pluck_return_value),
            ChannelWriteEntry(PREVIOUS, mapper=_pluck_save_value),
        ])],
    )},
    channels={
        START: EphemeralValue(input_type),  # (3)!
        END: LastValue(output_type, END),
        PREVIOUS: LastValue(save_type, PREVIOUS),
    },
    input_channels=START, output_channels=END, stream_channels=END,
    stream_mode=stream_mode, stream_eager=True,  # (4)!
    # ...
)
```

1. `_pluck_return_value` and `_pluck_save_value` split `entrypoint.final(value=..., save=...)`
   fields at write time, or forward plain return values unchanged to both channels.
2. `bound` (`get_runnable_for_entrypoint(func)`) reads `START` as its first argument and
   injects optional `previous`, `runtime`, `config`, `store`, or `writer` parameters via
   `_internal/_runnable.py::KWARGS_CONFIG_KEYS`.
3. `START` uses `EphemeralValue` to fire once per run, while `END` and `PREVIOUS` use
   `LastValue` for caller output and persisted thread state.
4. `stream_mode="updates"` and `stream_eager=True` emit per-task update chunks immediately
   upon task commit rather than waiting for the super-step barrier.

```python
# libs/langgraph/langgraph/pregel/_call.py (get_runnable_for_task)
seq = RunnableSeq(
    run,  # RunnableCallable(..., explode_args=True)  # (1)!
    ChannelWrite([ChannelWriteEntry(RETURN)]),  # (2)!
    name=name,
    trace_inputs=functools.partial(_explode_args_trace_inputs, inspect.signature(func)),
)

# libs/langgraph/langgraph/pregel/_algo.py (prepare_push_task_functional)
checkpoint_ns = f"{parent_ns}{NS_SEP}{name}" if parent_ns else name
task_id = task_id_func(  # (3)!
    checkpoint_id_bytes,
    checkpoint_ns,
    str(step),
    name,
    PUSH,
    task_path_str(task_path[1]),
    str(task_path[2]),
)
task_checkpoint_ns = f"{checkpoint_ns}:{task_id}"
in_progress_task_path = (*task_path[:3], True)  # (4)!
```

1. `RunnableCallable` sets `explode_args=True` so `Call.input` — an `(args, kwargs)` tuple
   — unpacks back into positional and keyword arguments on execution.
2. Every `@task` appends `(RETURN, result)` to its isolated `task.writes` deque via
   `ChannelWriteEntry(RETURN)` (`"__return__"`).
3. `task_id_func` (`_xxhash_str` for Checkpoint v4) hashes `checkpoint_id_bytes`
   (unhexlified `checkpoint["id"]`), `checkpoint_ns`, `step`, task name, `PUSH`, parent
   `task_path_str(task_path[1])`, and the `call_counter` index (`task_path[2]`).
4. Appending `True` to `in_progress_task_path` distinguishes an in-step `Call` PUSH task
   from a next-step `Send` PUSH task (`(*task_path[:3], False)`).

These structures enforce five runtime invariants across `PregelLoop`, `PregelRunner`, and `_algo.py`:

- **Single-Super-Step Execution Topology**: Because only `START` triggers the
  `@entrypoint` node and `END`/`PREVIOUS` have zero subscribers in `trigger_to_nodes`,
  each invocation runs inside a single **The Super-Step Loop** tick while multiplexing
  child `@task` futures inside `PregelRunner`.
- **Thread-Scoped `PREVIOUS` Injection**: **Checkpointing and Persistence** stores
  `PREVIOUS` (`"__previous__"`) in `checkpoint["channel_values"]`; during
  `prepare_single_task`,
  `runtime.override(previous=checkpoint["channel_values"].get(PREVIOUS, None))` populates
  `previous` and `runtime.previous` for the next run on the same `thread_id`.
- **In-Step `Call` vs. Next-Step `Send` Scheduling**: Unlike **Send and Command**, which
  queues `Send` packets into `TASKS` for step `n + 1`, `@task` routes
  `(PUSH, parent.path, write_idx, parent.id, Call)` through `PregelLoop.accept_push`
  mid-step and registers the resulting task directly in `FuturesDict`.
- **Virtual `RETURN` Channel Isolation**: `apply_writes` (`_algo.py`) ignores `RETURN` so
  task outputs never mutate `Pregel.channels`, while `PregelLoop.put_writes` persists
  `(task_id, RETURN, value)` and `map_output_updates` (`_io.py`) emits
  `{task.name: value}` chunks for **Streaming**.
- **Order-Dependent Resume Determinism**: Because `task_id` incorporates
  `scratchpad.call_counter()`, replaying an `@entrypoint` after `interrupt()` reproduces
  matching `task_id` hashes only when prior `@task` calls execute in a deterministic
  sequence up to the suspension point.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant EP as "entrypoint Task"
    participant CW as "_call.py::_call_with_options"
    participant RN as "PregelRunner (_call / _acall)"
    participant LP as "PregelLoop.accept_push"
    participant AL as "_algo.py::prepare_push_task_functional"
    participant EX as "FuturesDict & Executor"

    EP->>CW: "_TaskFunction(*args, **kwargs)"
    CW->>RN: "CONFIG_KEY_CALL -> _call(func, args)"
    RN->>LP: "accept_push(parent, idx, Call)"
    LP->>AL: "prepare_push_task_functional(Call)"
    AL-->>LP: "PregelExecutableTask (next_task)"
    LP->>LP: "reapply writes & match_cached_writes()"
    LP-->>RN: "next_task"
    alt "next_task.writes has RETURN or ERROR"
        RN-->>EP: "Resolved Future (short-circuit)"
    else "next_task.writes is empty"
        RN->>EX: "submit(run_with_retry, next_task)"
        EX->>LP: "on_done -> commit() -> put_writes()"
        EX-->>EP: "chain_future resolves SyncAsyncFuture"
    end
```

1. **Call Callback Binding** (`pregel/_runner.py::PregelRunner.tick`, `atick`):
   Launching the `@entrypoint` task in `run_with_retry` / `arun_with_retry` binds `configurable[CONFIG_KEY_CALL]` to a `functools.partial` of `_call` or `_acall` holding weak references to the parent task, `FuturesDict`, and `submit` alongside the bound `schedule_task` callback (`loop.accept_push` / `loop.aaccept_push`).
2. **Task Invocation Dispatch** (`func/__init__.py::_TaskFunction.__call__`, `pregel/_call.py::_call_with_options`):
   Invoking a `@task` (or `call()`) rejects sync callables carrying a `TimeoutPolicy` (`sync_timeout_unsupported`), reads `get_config()`, and delegates to `CONFIG_KEY_CALL`.
3. **In-Step Push Registration** (`pregel/_runner.py::_call`, `_acall_impl`, `pregel/_loop.py::PregelLoop.accept_push`):
   The callback increments `scratchpad.call_counter()` and passes `Call(...)` to `accept_push` (`aaccept_push`), routing `(PUSH, task.path, write_idx, task.id, call)` to `prepare_push_task_functional`.
4. **Pending-Write and Cache Hydration** (`pregel/_loop.py::PregelLoop.accept_push`, `AsyncPregelLoop.aaccept_push`):
   `accept_push` emits a `"tasks"` debug chunk, stores `self.tasks[pushed.id] = pushed`, restores checkpointed writes via `_reapply_writes_to_succeeded_nodes` when `not self.is_replaying`, and checks `match_cached_writes()` / `amatch_cached_writes()` for **Retries, Caching, and Timeouts** cache hits.
5. **Short-Circuit or Executor Submission** (`pregel/_runner.py::_call`, `_acall_impl`):
   If `next_task.writes` already holds `RETURN` or `ERROR`, `_call` / `_acall_impl` returns a pre-resolved `Future`; otherwise it submits `next_task` to the executor (`__next_tick__=True`, `__reraise_on_exit__=False`) with a recursive `CONFIG_KEY_CALL` binding and sets `futures[fut] = next_task`.
6. **Commit Ordering and Super-Step Exit** (`pregel/_runner.py::FuturesDict.on_done`, `pregel/_loop.py::PregelLoop.after_tick`):
   `FuturesDict.on_done` runs `PregelRunner.commit` -> `loop.put_writes` before `chain_future` unblocks `.result()` or `await`; once `@entrypoint` returns and `FuturesDict` drains, `after_tick` applies `END` and `PREVIOUS` writes so the next `tick()` exits with `status="done"`.

??? info "Under the hood: RETURN short-circuiting across interrupt() and Command(resume=...)"
    When an `@entrypoint` awaits a completed `@task` and subsequently suspends at
    `interrupt()`, `PregelRunner.commit` -> `PregelLoop.put_writes` has already recorded
    `(task_id, RETURN, value)` in `checkpoint_pending_writes` and persisted it to the
    checkpointer. As detailed in
    **Interrupts, Replay, and Resume**, `Command(resume=...)` re-executes the
    `@entrypoint` function from its top under the same `checkpoint["id"]` and `step` with
    `is_replaying=False`. When execution reaches the earlier `@task` call site,
    `accept_push` recomputes the identical `task_id`,
    `_reapply_writes_to_succeeded_nodes` populates `next_task.writes` from
    `checkpoint_pending_writes` (via `read_task_statuses`, which skips `CONTROL_WRITES` so
    failed or interrupted tasks retain empty `writes` and re-execute), and `_call` /
    `_acall_impl` short-circuits directly from `RETURN`:

    ```python
    if fut := next(
        (f for f, t in list(futures().items()) if t is not None and t == next_task.id),
        None,
    ):
        pass  # (1)!
    elif next_task.writes:
        fut = concurrent.futures.Future()
        ret = next((v for c, v in next_task.writes if c == RETURN), MISSING)  # (2)!
        if ret is not MISSING:
            fut.set_result(ret)
        elif exc := next((v for c, v in next_task.writes if c == ERROR), None):
            fut.set_exception(exc if isinstance(exc, BaseException) else Exception(exc))
        else:
            fut.set_result(None)
    ```

    1. Checks `FuturesDict` for an existing future entry (`t == next_task.id`) before
       allocating or submitting a new future.
    2. Resolves the future immediately from restored `PendingWrite` or `BaseCache`
       `RETURN` tuples without re-invoking `call.func` (keeping a defensive `ERROR`
       branch even though `read_task_statuses` and `_cacheable` exclude `ERROR`).

??? info "Under the hood: SyncAsyncFuture, sync-in-async bridging, and chain_future ordering"
    `SyncAsyncFuture` (`libs/langgraph/langgraph/pregel/_call.py`) subclasses
    `concurrent.futures.Future` and defines `__await__` for static type checking, while
    runtime future allocation splits between `_call` and `_acall`
    (`libs/langgraph/langgraph/pregel/_runner.py`). Inside `AsyncPregelLoop`, `_acall`
    checks `asyncio.current_task() is not None`: async `@entrypoint` coroutines receive an
    `asyncio.Future`, whereas sync `@entrypoint` functions running inside
    `run_in_executor` worker threads receive a `concurrent.futures.Future` bridged onto
    the event loop via `run_coroutine_threadsafe(_acall_impl(...), loop, lazy=False)`.
    Both paths wrap the executor future with `chain_future(fut, destination)`
    (`libs/langgraph/langgraph/_internal/_future.py`), ensuring `FuturesDict.on_done`
    completes `PregelRunner.commit` (persisting `RETURN` writes and emitting `"updates"`
    stream chunks) before the caller-visible future resolves.

??? info "Under the hood: SKIP_RERAISE_SET and nested GraphInterrupt suppression"
    `_call` and `_acall_impl` insert every submitted child future into `SKIP_RERAISE_SET`
    (`libs/langgraph/langgraph/pregel/_executor.py`) and pass `__reraise_on_exit__=False`.
    Non-`GraphBubbleUp` task exceptions (after `RetryPolicy` exhaustion) bypass
    `_should_stop_others`, `_panic_or_proceed`, and executor exit re-raising, transferring
    solely across `chain_future` so the awaiting parent `@entrypoint` can catch them via
    standard `try`/`except` around `fut.result()` or `await fut`. By contrast,
    `_panic_or_proceed` checks `isinstance(exc, GraphInterrupt)` before
    `SKIP_RERAISE_SET`, while `prepare_push_task_functional` marks child paths with
    `in_progress_task_path = (*task_path[:3], True)` so `PregelLoop.output_writes`
    suppresses duplicate child `INTERRUPT` stream chunks.
