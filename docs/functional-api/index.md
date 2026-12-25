# Functional API

The Functional API lowers imperative Python control flow and futures onto the Bulk Synchronous Parallel (`Pregel`) engine without constructing a declarative `StateGraph`. `@entrypoint` compiles a callable into a single-node, three-channel `Pregel` graph, while `@task` schedules concurrent in-step `(PUSH, ..., Call)` futures with checkpointed `RETURN` memoization across `interrupt()` resumes. The subsystem lives in `libs/langgraph/langgraph/func/__init__.py` and `libs/langgraph/langgraph/pregel/_call.py`.

## Conceptual Model

Whereas **Send and Command** queues `(PUSH, idx)` packets in `TASKS` for the *next* super-step, a `@task` call inside an `@entrypoint` injects a `Call` task directly into the *active* super-step's `PregelRunner`. Every `@task` commits a `RETURN` pending write upon completion, allowing re-executions after `interrupt()` to short-circuit finished futures from **Checkpointing and Persistence** state.

```mermaid
flowchart LR
    Start["START (EphemeralValue)"] --> Entry["@entrypoint PregelNode"]
    PrevIn["PREVIOUS (LastValue)"] -.->|"Runtime.previous"| Entry
    Entry -->|"_call() / _acall()"| Push["accept_push(Call)"]
    Push -->|"cached RETURN?"| Fut["SyncAsyncFuture"]
    Push -->|"empty writes"| Runner["PregelRunner FuturesDict"]
    Runner -->|"ChannelWrite(RETURN)"| Fut
    Entry -->|"_pluck_return_value"| End["END (LastValue)"]
    Entry -->|"_pluck_save_value"| PrevOut["PREVIOUS (LastValue)"]
```

## Core Mechanism

`entrypoint.__call__` wraps a sync or async single-argument callable into a one-node `Pregel` instance wired to `START`, `END`, and `PREVIOUS` (**Channels**), defaulting to `stream_mode="updates"` and `stream_eager=True` so **Streaming** emits each task completion before the step barrier. Returning `entrypoint.final(value=..., save=...)` decouples the caller-facing `END` payload from the checkpointed `PREVIOUS` state injected on the next run for that `thread_id`.

`@task` wraps a callable in `_TaskFunction`, delegating calls via `pregel/_call.py::_call_with_options` (also exposed as `call()`) to `RunnableConfig["configurable"][CONFIG_KEY_CALL]`. `PregelRunner` executes each call through `run_with_retry` / `arun_with_retry` (**Retries, Caching, and Timeouts**) behind a `SyncAsyncFuture[T]`; on `Command(resume=...)` after `interrupt()` (**Interrupts, Replay, and Resume**), `@entrypoint` re-runs from its top while completed `@task` calls short-circuit from persisted `RETURN` writes.

```python
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.func import entrypoint, task
from langgraph.types import RetryPolicy, interrupt


@task(retry_policy=RetryPolicy(max_attempts=3))
def score_item(item: str) -> int:
    return len(item)  # (1)!


@entrypoint(checkpointer=InMemorySaver())
def batch_review(
    items: list[str], *, previous: list[int] | None = None  # (2)!
) -> entrypoint.final[dict[str, object], list[int]]:
    futures = [score_item(x) for x in items]  # (3)!
    scores = [f.result() for f in futures]
    approval = interrupt({"scores": scores, "prior": previous})  # (4)!
    return entrypoint.final(
        value={"approved": approval, "scores": scores},
        save=scores,  # (5)!
    )
```

1. `get_runnable_for_task` wraps `score_item` in a `RunnableSeq` whose trailing `ChannelWrite` records `(RETURN, result)` in the task's pending writes.
2. `RunnableCallable` inspects optional keyword parameters (`previous`, `runtime`, `config`) and injects `Runtime.previous` hydrated from `checkpoint["channel_values"].get(PREVIOUS, None)`.
3. Each `score_item(x)` call invokes `CONFIG_KEY_CALL`, registering an in-step `(PUSH, ...)` task on `PregelRunner`'s `FuturesDict` for concurrent execution.
4. `interrupt()` raises `GraphInterrupt` after the `score_item` futures have already committed their `RETURN` writes via `PregelRunner.commit`.
5. `_pluck_return_value` writes `value` to `END` while `_pluck_save_value` writes `save` to `PREVIOUS` for the next invocation on the thread.

| Primitive / Channel | Backing Symbol | Runtime Semantics |
| :--- | :--- | :--- |
| `@entrypoint` | `func/__init__.py::entrypoint` | Compiles a 1-node `Pregel` graph (`stream_mode="updates"`, `stream_eager=True`). |
| `START` | `EphemeralValue(input_type)` | Triggers the single `PregelNode` with the first positional argument and clears at step end. |
| `END` | `LastValue(output_type, END)` | Receives `_pluck_return_value` output and serves as `output_channels` and `stream_channels`. |
| `PREVIOUS` | `LastValue(save_type, PREVIOUS)` | Persists `_pluck_save_value` across runs and populates `Runtime.previous` in `prepare_single_task`. |
| `entrypoint.final[R, S]` | `func/__init__.py::entrypoint.final` | Dataclass envelope splitting node output into `value` (`END`) and `save` (`PREVIOUS`). |
| `@task` / `call()` | `pregel/_call.py::_call_with_options` | Dispatches `(args, kwargs)` through `CONFIG_KEY_CALL` to schedule an in-step `Call` PUSH task. |
| `SyncAsyncFuture[T]` | `pregel/_call.py::SyncAsyncFuture` | `concurrent.futures.Future` subclass adding `__await__` so typing permits `.result()` and `await`. |

## Under the Hood

??? info "Under the hood: Single-node Pregel assembly and split write mappers"
    `libs/langgraph/langgraph/func/__init__.py::entrypoint.__call__` rejects generator functions (`NotImplementedError`), reflects the first parameter and return annotations (unpacking `entrypoint.final[R, S]` into distinct `output_type` and `save_type`), and binds the function with `libs/langgraph/langgraph/pregel/_call.py::get_runnable_for_entrypoint` (`trace=False`, `recurse=False`). When `STRICT_MSGPACK_ENABLED` is active, `_serde.build_serde_allowlist` and `_serde.apply_checkpointer_allowlist` register `input_type`, `output_type`, `save_type`, and `context_schema` on the checkpointer.

    ```python
    graph: Pregel[Any, ContextT, Any, Any] = Pregel(
        nodes={func.__name__: PregelNode(
            bound=bound, triggers=[START], channels=START, timeout=self.timeout,
            writers=[ChannelWrite([
                ChannelWriteEntry(END, mapper=_pluck_return_value),  # (1)!
                ChannelWriteEntry(PREVIOUS, mapper=_pluck_save_value),
            ])],
        )},
        channels={
            START: EphemeralValue(input_type),
            END: LastValue(output_type, END),
            PREVIOUS: LastValue(save_type, PREVIOUS),
        },
        input_channels=START, output_channels=END, stream_channels=END,  # ...
    )
    ```

    1. When the callable returns a plain object instead of `entrypoint.final`, both `_pluck_return_value` and `_pluck_save_value` pass the raw return value through to `END` and `PREVIOUS`.

??? info "Under the hood: In-step Call scheduling and FuturesDict injection"
    Inside **The Super-Step Loop**, `libs/langgraph/langgraph/pregel/_runner.py::_call` (sync) and `_acall_impl` (async) increment `PregelScratchpad.call_counter()` on the parent task and pass `Call(func, (args, kwargs), ...)` into `PregelLoop.accept_push` (or `AsyncPregelLoop.aaccept_push`). `accept_push` delegates `(PUSH, task.path, write_idx, task.id, call)` to `libs/langgraph/langgraph/pregel/_algo.py::prepare_push_task_functional`, which hashes the parent path and call index via `xxh3_128_hexdigest` to produce a deterministic `task_id` and sets `in_progress_task_path = (*task_path[:3], True)` so `PregelLoop.output_writes` suppresses duplicate child interrupt chunks.

    If `next_task` has not yet run (and did not hit `match_cached_writes()` in `BaseCache`), `_call` / `_acall_impl` submits `next_task` to the executor with `__next_tick__=True` and `__reraise_on_exit__=False`, registers its future in `SKIP_RERAISE_SET`, and inserts `futures()[fut] = next_task` into the live `FuturesDict`. Adding the future to `FuturesDict` increments `futures.counter` and clears `futures.event`, keeping the current super-step open while routing task exceptions back through the parent future rather than aborting the runner tick directly.

??? info "Under the hood: RETURN short-circuiting and SyncAsyncFuture chaining"
    `libs/langgraph/langgraph/pregel/_call.py::get_runnable_for_task` sets `explode_args=True` on `RunnableCallable` and appends `ChannelWrite([ChannelWriteEntry(RETURN)])`. In `_algo.py::apply_writes`, `RETURN` writes are ignored during channel state updates (**Channels**), whereas `libs/langgraph/langgraph/pregel/_io.py::map_output_updates` extracts `(RETURN, value)` so `stream_mode="updates"` yields `{task.name: value}` as each `@task` commits.

    During `accept_push`, `PregelLoop._reapply_writes_to_succeeded_nodes({pushed.id: pushed})` restores checkpointed output writes (excluding `CONTROL_WRITES` such as `ERROR` and `INTERRUPT`) whenever `not self.is_replaying`; if `_call` or `_acall_impl` observes non-empty `next_task.writes`, it resolves a fresh future directly from the persisted `RETURN` entry without re-invoking `call.func`. For newly scheduled tasks, `libs/langgraph/langgraph/_internal/_future.py::chain_future` links the worker future to a caller-facing `concurrent.futures.Future` (or `asyncio.Future` when `_acall` detects `asyncio.current_task() is not None`) so `FuturesDict.on_done` runs `PregelRunner.commit` before `.result()` or `await` unblocks.

    ```python
    elif next_task.writes:
        fut = concurrent.futures.Future()
        ret = next((v for c, v in next_task.writes if c == RETURN), MISSING)  # (1)!
        if ret is not MISSING:
            fut.set_result(ret)
        elif exc := next((v for c, v in next_task.writes if c == ERROR), None):
            fut.set_exception(
                exc if isinstance(exc, BaseException) else Exception(exc)
            )
        else:
            fut.set_result(None)
    ```

    1. In `libs/langgraph/langgraph/pregel/_runner.py::_call` (mirrored in `_acall_impl`), restored `RETURN` writes short-circuit executor submission across `interrupt()` resumes and `BaseCache` hits (while keeping a defensive `ERROR` fallback branch).

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Functional API — Internals](internals.md) for the symbol-to-file source map, `Call` and `(PUSH, ..., True)` task-path invariants, and the step-by-step execution trace through `accept_push`, `prepare_push_task_functional`, and `_call` / `_acall`.
