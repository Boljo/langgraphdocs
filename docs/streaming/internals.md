# Streaming — Internals

[← Streaming](index.md)

`Pregel` implements run-time event multiplexing across `libs/langgraph/langgraph/pregel/` (`protocol.py`, `main.py`, `_loop.py`, `_runner.py`, `_io.py`, `_messages.py`, `_tools.py`, `debug.py`), `libs/langgraph/langgraph/_internal/_queue.py`, and `libs/langgraph/langgraph/types.py`. These modules funnel loop-boundary state transitions and inline task callbacks into a single non-blocking queue drained by `Pregel.stream` and `Pregel.astream`.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `StreamChunk`, `StreamProtocol` | `libs/langgraph/langgraph/pregel/protocol.py` | Defines the internal `(namespace, mode, payload)` 3-tuple and the slotted callable sink holding active `modes`. |
| `DuplexStream` | `libs/langgraph/langgraph/pregel/_loop.py` | Multiplexes each `StreamChunk` across multiple `StreamProtocol` sinks whose `modes` contain `chunk[1]`. |
| `SyncQueue`, `AsyncQueue` | `libs/langgraph/langgraph/_internal/_queue.py` | Unbounded FIFO queues providing non-consuming `waiter()` futures and `wait()` coroutines for zero-worker runner wakeups. |
| `Pregel.stream`, `Pregel.astream`, `_output` | `libs/langgraph/langgraph/pregel/main.py` | Wires queues, callback handlers, and `Runtime.stream_writer`, then drains and coerces `v1` or `v2` chunks on each runner yield. |
| `PregelRunner.tick`, `PregelRunner.atick` | `libs/langgraph/langgraph/pregel/_runner.py` | Waits on task futures alongside `futures[get_waiter()] = None` and yields to drain `_output` on every wakeup or task finish. |
| `PregelLoop._emit`, `PregelLoop.output_writes` | `libs/langgraph/langgraph/pregel/_loop.py` | Emits loop-level `values`, `updates`, `checkpoints`, `tasks`, and `debug` events at step boundaries and task commits. |
| `map_output_values`, `map_output_updates` | `libs/langgraph/langgraph/pregel/_io.py` | Reads post-step channel values and groups committed task writes by node name while filtering `TAG_HIDDEN`, `ERROR`, and `INTERRUPT`. |
| `map_debug_checkpoint`, `map_debug_tasks`, `map_debug_task_results` | `libs/langgraph/langgraph/pregel/debug.py` | Builds `CheckpointPayload`, `TaskPayload`, and `TaskResultPayload` dicts, folding repeated channel writes under `"$writes"`. |
| `StreamMessagesHandler`, `StreamMessagesHandlerV2` | `libs/langgraph/langgraph/pregel/_messages.py` | Inline LangChain callbacks (`run_inline = True`) streaming chat-model tokens or events and deduplicating node-output `BaseMessage` instances. |
| `StreamToolCallHandler`, `_tool_call_writer` | `libs/langgraph/langgraph/pregel/_tools.py` | Inline `on_tool_*` callback handler and scoped `ContextVar` emitting `tool-started`, `tool-output-delta`, `tool-finished`, and `tool-error` payloads. |
| `StreamMode`, `StreamWriter`, `StreamPart`, `GraphOutput` | `libs/langgraph/langgraph/types.py` | Declares the 8 mode literals, custom writer callable, `v2` discriminated `TypedDict` union, and `invoke(..., version="v2")` container. |

## Data Structures, Types, and Invariants

Internal producers always emit uniform `StreamChunk` 3-tuples—through `StreamProtocol` for loop events or directly into the queue sink for inline callbacks and custom writes—deferring caller-facing formatting to `_output`.

```python
# libs/langgraph/langgraph/pregel/protocol.py & _loop.py
StreamChunk = tuple[tuple[str, ...], str, Any]  # (1)!


class StreamProtocol:
    __slots__ = ("modes", "__call__")  # (2)!
    modes: set[StreamMode]
    __call__: Callable[[StreamChunk], None]

    def __init__(
        self, __call__: Callable[[StreamChunk], None], modes: set[StreamMode]
    ) -> None:
        self.__call__ = __call__
        self.modes = modes


def DuplexStream(*streams: StreamProtocol) -> StreamProtocol:
    def __call__(value: StreamChunk) -> None:
        for stream in streams:
            if value[1] in stream.modes:  # (3)!
                stream(value)

    return StreamProtocol(__call__, {mode for s in streams for mode in s.modes})
```

1. Every chunk carries `(checkpoint_ns_tuple, mode, payload)` internally, deferring `v1` tuple unpacking or `v2` `StreamPart` wrapping to `main.py::_output`.
2. `StreamProtocol` pairs the queue insertion callable (`SyncQueue.put` or `AsyncQueue.put_nowait`) with the union of requested `stream_mode` and `print_mode` values.
3. When `PregelLoop.__init__` finds an outer `CONFIG_KEY_STREAM` in `config["configurable"]`, `DuplexStream` fans chunks out to each subscribed sink matching `value[1]`.

```python
# libs/langgraph/langgraph/_internal/_queue.py
class SyncQueue:
    def __init__(self):
        self._queue = deque()
        self._count = threading.Semaphore(0)
        self._lock = threading.Lock()
        self._waiters: list[concurrent.futures.Future[None]] = []  # (1)!

    def put(self, item, block=True, timeout=None):
        self._queue.append(item)
        self._count.release()
        with self._lock:
            waiters, self._waiters = self._waiters, []
        for waiter in waiters:
            if not waiter.done():
                waiter.set_result(None)  # (2)!

    def waiter(self) -> concurrent.futures.Future[None]:
        waiter: concurrent.futures.Future[None] = concurrent.futures.Future()
        with self._lock:
            if self._queue:
                waiter.set_result(None)  # (3)!
            else:
                self._waiters.append(waiter)
        return waiter
```

1. `_waiters` tracks non-consuming notification futures registered by the main `PregelRunner` loop; `AsyncQueue.wait()` implements the `asyncio.Queue` equivalent via `_getters`.
2. `put()` appends the item, increments `_count`, and resolves all pending waiters in-place on the producer thread without spawning a pump worker.
3. `waiter()` resolves immediately if `_queue` is already non-empty under `_lock`, preventing lost-wakeup races between concurrent task callbacks and runner polls.

```python
# libs/langgraph/langgraph/pregel/main.py (inside _output)
while True:
    try:
        ns, mode, payload = getter()  # (1)!
    except empty_exc:
        break
    # ... print_mode console rendering elided ...
    if mode in stream_mode:
        if version == "v2":
            if mode == "values":
                ints: tuple[Interrupt, ...] = ()
                if isinstance(payload, dict):
                    ints = payload.pop(INTERRUPT, ())  # (2)!
                    if output_mapper:
                        payload = output_mapper(payload)
                yield {"type": mode, "ns": ns, "data": payload, "interrupts": ints}
            elif mode in ("checkpoints", "debug"):
                if state_mapper:
                    _coerce_checkpoint_values(payload, state_mapper)  # (3)!
                yield {"type": mode, "ns": ns, "data": payload}
            else:
                yield {"type": mode, "ns": ns, "data": payload}
        # ... version == "v1" yields tuple/payload combinations by list & subgraphs ...
```

1. `_output` drains `SyncQueue.get` (until `queue.Empty`) or `AsyncQueue.get_nowait` (until `asyncio.QueueEmpty`) non-blockingly whenever `PregelRunner` yields.
2. In `version="v2"`, `"values"` parts extract `"__interrupt__"` (**Interrupts, Replay, and Resume**) into the typed `"interrupts"` field and coerce `"data"` through `_output_mapper` (**State Schemas and Reducers**).
3. `_coerce_checkpoint_values` applies `_state_mapper` to `"checkpoints"` and `"debug"` snapshots; `Pregel.invoke(..., version="v2")` consumes `"values"` parts to return `GraphOutput(value, interrupts)`.

Four runtime invariants govern queue wakeups, thread safety, and mode isolation:

- **Zero-Worker Waiter Multiplexing**: `Pregel.stream` and `astream` pass `get_waiter` to `PregelRunner.tick` / `atick` (**The Super-Step Loop**) only when `stream_eager`, `subgraphs`, or an inline mode (`"messages"`, `"custom"`, `"tools"`) is enabled. Supplying `get_waiter` disables the single-task fast path and inserts `futures[get_waiter()] = None` into `FuturesDict`, waking the caller mid-step via `FIRST_COMPLETED` without occupying a worker thread.
- **Thread-Safe Async Enqueueing**: `AsyncPregelLoop` calls `stream.put_nowait` directly on the event-loop thread, whereas `astream` binds callbacks, `Runtime.stream_writer`, and `CONFIG_KEY_STREAM` to `partial(aioloop.call_soon_threadsafe, stream.put_nowait)` for safe pushes from synchronous worker threads.
- **Loop-Emitted vs. Inline Callback Partition**: `PregelLoop._emit` and `output_writes` emit `"checkpoints"`, `"tasks"`, `"updates"`, `"values"`, and `"debug"` (synthesized by wrapping `"checkpoints"` and `"tasks"` in `{step, timestamp, type, payload}`). Inline modes (`"messages"`, `"tools"`, `"custom"`) bypass `PregelLoop` and push directly from running tasks via `run_inline = True` callbacks or `Runtime.stream_writer` (**Architecture Overview**).
- **LLM Tool-Call Chunks vs. Tool Execution Lifecycle**: `StreamMessagesHandler` (`on_llm_new_token`) and `StreamMessagesHandlerV2` (active only with `version="v2"` plus `CONFIG_KEY_STREAM_MESSAGES_V2`, forwarding `on_stream_event` dicts while skipping `ToolMessage` node outputs) emit model generations including `AIMessageChunk.tool_call_chunks`. Independently, `StreamToolCallHandler` (`stream_mode="tools"`) hooks `on_tool_*` callbacks during tool execution to emit `ToolsPayload` events (`"tool-started"`, `"tool-output-delta"`, `"tool-finished"`, `"tool-error"`) keyed by `tool_call_id`.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant S as "Pregel.stream / _output"
    participant Q as "SyncQueue / AsyncQueue"
    participant L as "PregelLoop"
    participant R as "PregelRunner"
    participant M as "StreamMessagesHandler"
    participant T as "StreamToolCallHandler"
    participant W as "Runtime.stream_writer"
    participant N as "PregelExecutableTask"

    S->>L: "tick() -> _emit(checkpoints, tasks)"
    L->>Q: "StreamProtocol((ns, mode, payload))"
    S->>R: "runner.tick(tasks, get_waiter)"
    R->>Q: "futures[get_waiter()] = None"
    R->>N: "submit(run_with_retry, task)"
    N->>M: "on_llm_new_token / on_chain_end"
    M->>Q: "put((ns, messages, (msg, meta)))"
    N->>T: "on_tool_start / on_tool_end"
    T->>Q: "put((ns, tools, payload))"
    N->>W: "stream_writer(chunk)"
    W->>Q: "put((ns, custom, chunk))"
    Q-->>R: "waiter resolves -> yield"
    S->>Q: "_output() drains v1 or v2 chunks"
    N-->>R: "FuturesDict.on_done -> commit()"
    R->>L: "put_writes(task.id, task.writes)"
    L->>Q: "output_writes() -> _emit(updates, tasks)"
    S->>L: "after_tick() -> _emit(values)"
```

1. **`Pregel.stream` / `Pregel.astream`** (`libs/langgraph/langgraph/pregel/main.py`): Allocates `SyncQueue` or `AsyncQueue`, normalizes `stream_modes` in `_defaults`, registers `StreamMessagesHandler` and `StreamToolCallHandler` on `run_manager.inheritable_handlers`, and binds `stream_writer` onto `Runtime`.
2. **`PregelLoop.__init__`, `__enter__` / `__aenter__`, & `_first`** (`libs/langgraph/langgraph/pregel/_loop.py`): Wraps `self.stream` in `DuplexStream` during `__init__` if `CONFIG_KEY_STREAM` is inherited, then restores channels from the active checkpoint (**Checkpointing and Persistence**) upon entering the loop. On a resumed run, `_first` immediately emits baseline state via `_emit("values", map_output_values, ...)`.
3. **`PregelLoop.tick`** (`_loop.py`): Invokes `_prepare_tasks_and_emit_checkpoint` to schedule tasks and emit `"checkpoints"` (`debug.py::map_debug_checkpoint`) when a saver is active, then emits `"tasks"` start payloads (`debug.py::map_debug_tasks`) and `output_writes(..., cached=True)` for any writes restored by `_reapply_writes_to_succeeded_nodes`.
4. **`PregelRunner.tick` / `atick`** (`libs/langgraph/langgraph/pregel/_runner.py`): Yields once before task execution so `_output` flushes pre-step chunks, then waits on task futures alongside `futures[get_waiter()] = None` and yields whenever a task or queue waiter completes.
5. **`StreamMessagesHandler`, `StreamToolCallHandler`, & `stream_writer`** (`_messages.py`, `_tools.py`, `main.py`): Run inline during task execution, resolve the containing namespace tuple (via `_messages.py::graph_namespace` on callback metadata or `configurable["checkpoint_ns"]` in `stream_writer`), and enqueue `"messages"`, `"tools"`, or `"custom"` chunks that wake the queue waiter.
6. **`PregelRunner.commit` -> `PregelLoop.put_writes` -> `output_writes`** (`_runner.py`, `_loop.py`): Commits finished or interrupted task writes (alongside `match_cached_writes` hits), emitting `"updates"` via `_io.py::map_output_updates` (or `{INTERRUPT: ...}` on `"updates"` and `"values"`) plus non-cached `"tasks"` results via `debug.py::map_debug_task_results`.
7. **`PregelLoop.after_tick` & `_output`** (`_loop.py`, `main.py`): Applies step writes across **Channels**, emits `"values"` (`_io.py::map_output_values`) when `updated_channels` overlaps `output_keys`, and drains remaining chunks on the next runner yield or loop exit (including `_suppress_interrupt` flushing partial-step writes).

??? info "Under the hood: Identity-prefix message scanning and seen-ID deduplication"
    `_messages.py::StreamMessagesHandler` tracks emitted `BaseMessage.id` strings in `self.seen` (assigning a `uuid4()` string when `message.id is None`) so messages streamed via `on_llm_new_token` or `on_llm_end` are not re-emitted in `on_chain_end`. During `on_chain_start`, `_see_list` compares input message lists by object identity (`operator.is_`) against `self._scanned` (and `self._sub_scanned`, LRU-capped at `_MAX_SUBGRAPH_SCANNED = 32` under `self._scanned_lock`), scanning only appended suffixes and stopping prefix caching at any message without a non-empty `id`.

    On `on_chain_end`, the handler unwraps `Command.update` (**Send and Command**) and inspects `dict`, sequence, Pydantic, or dataclass outputs via `_find_and_emit_messages` and `_state_items`. It emits only unseen tail messages and evicts finished child prefixes via `_evict_sub_scanned`.

??? info "Under the hood: Scoped _tool_call_writer ContextVar and interrupt suppression"
    `_tools.py::StreamToolCallHandler._start` filters `TAG_NOSTREAM` and out-of-scope namespaces in `_ns_for_emit`, resolves `tool_call_id` (falling back to `str(run_id)`), and installs a `"tool-output-delta"` closure in the `_tool_call_writer` `ContextVar`. Because LangChain's `on_tool_end` and `on_tool_error` callbacks omit `tool_call_id`, `self._run_to_call[run_id]` correlates each active `UUID` to `(ns, tool_call_id, token)`.

    ```python
    # libs/langgraph/langgraph/pregel/_tools.py
    def _error(self, error: BaseException, *, run_id: UUID) -> None:
        info = self._run_to_call.pop(run_id, None)  # (1)!
        if info is None:
            return
        ns, tool_call_id, token = info
        self._reset_writer(token)  # (2)!
        if isinstance(error, (GraphInterrupt, GraphDrained)):  # (3)!
            return
        self.stream((ns, "tools", {
            "event": "tool-error", "tool_call_id": tool_call_id, "message": str(error),
        }))
    ```

    1. Pops the correlated `(ns, tool_call_id, token)` tuple recorded during `on_tool_start`.
    2. `_reset_writer` resets `_tool_call_writer` and swallows `ValueError` if `on_tool_end` or `on_tool_error` executes in a different thread context.
    3. `GraphInterrupt` and `GraphDrained` pause rather than fail tool execution, so `_error` suppresses `"tool-error"` and lets the resumed run emit fresh lifecycle events.

??? info "Under the hood: Multi-write channel folding and initial-checkpoint coercion guard"
    When one task writes multiple values to the same channel in a single super-step, `_io.py::map_output_updates` inspects `Counter(chan for chan, _ in writes)` and emits separate `{chan: value}` update entries under that node's key, whereas `debug.py::map_task_result_writes` folds repeated writes into `{chan: {"$writes": [w1, w2, ...]}}`. During `version="v2"` coercion, `main.py::_coerce_checkpoint_values` skips `_state_mapper` whenever `"__start__"` is present in `next` (on direct checkpoint payloads or `payload["payload"]["next"]` inside `"debug"` wrappers) because the initial input checkpoint predates full channel hydration and could fail Pydantic or dataclass validation.
