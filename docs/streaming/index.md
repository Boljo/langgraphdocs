# Streaming

`Pregel.stream()` and `Pregel.astream()` multiplex super-step state transitions and real-time intra-node events onto one caller-driven iterator without spawning background pump threads. While **The Super-Step Loop** commits channel writes only at step boundaries, an unbounded FIFO queue (`SyncQueue` or `AsyncQueue`) merges `StreamProtocol` loop emissions with direct mid-step callback and custom writes to wake the runner immediately. The streaming subsystem lives under `libs/langgraph/langgraph/pregel/` and `libs/langgraph/langgraph/_internal/_queue.py`.

## Conceptual Model

Every emitter normalizes events into a 3-tuple `StreamChunk = tuple[tuple[str, ...], str, Any]` representing `(namespace, mode, payload)` (`libs/langgraph/langgraph/pregel/protocol.py::StreamChunk`). Step-boundary loop hooks and inline node callbacks push chunks into one shared queue, waking `PregelRunner` so `_output()` drains chunks to the caller as they arrive.

```mermaid
flowchart LR
    Loop["PregelLoop._emit() / output_writes()"] -->|"5 loop StreamMode events"| Proto["StreamProtocol"]
    Proto --> Queue["SyncQueue / AsyncQueue"]
    Msg["StreamMessagesHandler"] -->|"messages"| Queue
    Tool["StreamToolCallHandler"] -->|"tools"| Queue
    Custom["Runtime.stream_writer"] -->|"custom"| Queue
    Queue -.->|"waiter() / wait() wakeup"| Runner["PregelRunner.tick() / atick()"]
    Queue --> Out["_output() -> v1 / v2 StreamPart"]
```

## Core Mechanism

`Pregel.stream()` (`libs/langgraph/langgraph/pregel/main.py::Pregel.stream`) and `Pregel.astream()` partition the eight `StreamMode` values by emission site. Loop-emitted modes (`"values"`, `"updates"`, `"checkpoints"`, `"tasks"`, `"debug"`) fire inside `PregelLoop` at scheduling, task-commit, and step barriers, gated by `StreamProtocol.modes`. Inline modes (`"messages"`, `"tools"`, `"custom"`) push directly to the queue during node execution via `run_inline = True` callbacks or **Architecture Overview** `Runtime.stream_writer`.

When `_output()` drains the queue, `version="v1"` yields raw payloads—or `(mode, payload)`, `(ns, payload)`, and `(ns, mode, payload)` tuples when `stream_mode` is a list and/or `subgraphs=True`. Selecting `version="v2"` wraps every chunk in a typed `StreamPart` dictionary (`{"type", "ns", "data"}`), pops **Interrupts, Replay, and Resume** payloads on `"values"` chunks into `ValuesStreamPart["interrupts"]`, and runs `_output_mapper` or `_state_mapper` (**State Schemas and Reducers**) to coerce Pydantic or dataclass schemas. `Pregel.invoke(..., version="v2")` and `ainvoke(..., version="v2")` consume the v2 `"values"` stream to return `GraphOutput(value=..., interrupts=...)` (`libs/langgraph/langgraph/types.py::GraphOutput`).

```python
# libs/langgraph/langgraph/pregel/main.py
stream = SyncQueue()  # (1)!
# ...
if "messages" in stream_modes:
    stream_handlers.append(messages_handler_cls(stream.put, subgraphs))  # (2)!
if "tools" in stream_modes:
    stream_handlers.append(StreamToolCallHandler(stream.put, subgraphs))
run_manager.inheritable_handlers.extend(stream_handlers)
# ...
with SyncPregelLoop(
    input, stream=StreamProtocol(stream.put, stream_modes),  # (3)!
    # ...
) as loop:
    while loop.tick():
        for _ in runner.tick(
            [t for t in loop.tasks.values() if not t.writes],
            get_waiter=get_waiter,  # (4)!
            schedule_task=loop.accept_push,
        ):
            yield from _output(
                stream_mode, print_mode, subgraphs, stream.get,
                queue.Empty, version, _output_mapper, _state_mapper,
            )
        loop.after_tick()
```

1. `SyncQueue` (or `AsyncQueue` with `aioloop.call_soon_threadsafe(stream.put_nowait, ...)` in `astream()`) buffers `StreamChunk` tuples in FIFO order.
2. `StreamMessagesHandler` (or `StreamMessagesHandlerV2`) and `StreamToolCallHandler` attach as inheritable inline callbacks targeting `stream.put`.
3. `StreamProtocol` binds the active `modes` set and queue sink for `PregelLoop._emit()` and `PregelLoop.output_writes()`.
4. `get_waiter` supplies a zero-worker future so `runner.tick()` yields mid-step on inline pushes before `loop.after_tick()` commits writes.

| `StreamMode` | Emission Path | Backing Symbol | Emitted Payload |
| :--- | :--- | :--- | :--- |
| `"values"` | Loop (`_first`, `output_writes`, `after_tick`, `_suppress_interrupt`) | `_io.py::map_output_values` | Full `output_keys` channel state snapshot after each step modifying an output channel, plus `__interrupt__` on task interrupt. |
| `"updates"` | Loop (`put_writes` -> `output_writes`, `_suppress_interrupt`) | `_io.py::map_output_updates` | Per-task `{node_name: writes}` delta on task commit (or `{"__interrupt__": ...}`), adding `"__metadata__": {"cached": True}` when `cached=True`. |
| `"checkpoints"` | Loop (`_prepare_tasks_and_emit_checkpoint`) | `debug.py::map_debug_checkpoint` | `CheckpointPayload` mirroring **Checkpointing and Persistence** `StateSnapshot` fields (`config`, `parent_config`, `values`, `metadata`, `next`, `tasks`) when a checkpointer is active. |
| `"tasks"` | Loop (`tick`, `accept_push`, `output_writes`) | `debug.py::map_debug_tasks`, `map_debug_task_results` | `TaskPayload` (`id`, `name`, `input`, `triggers`) on task start and `TaskResultPayload` (`id`, `name`, `result`, `error`, `interrupts`) on uncached task finish. |
| `"debug"` | Loop (`_emit` `debug_remap`) | `_loop.py::PregelLoop._emit` | `DebugPayload` wrapper (`{step, timestamp, type, payload}`) combining `"checkpoints"` (`"checkpoint"`) and `"tasks"` (`"task"`, `"task_result"`). |
| `"messages"` | Inline callback (`run_inline = True`) | `_messages.py::StreamMessagesHandler`, `StreamMessagesHandlerV2` | `(BaseMessage, metadata)` 2-tuples from LLM token streams (including `AIMessageChunk.tool_call_chunks`) and deduplicated `BaseMessage` node outputs. |
| `"tools"` | Inline callback + `ContextVar` | `_tools.py::StreamToolCallHandler`, `_tool_call_writer` | `ToolsPayload` dicts tracking tool execution lifecycle (`"tool-started"`, `"tool-output-delta"`, `"tool-finished"`, `"tool-error"`) by `tool_call_id`. |
| `"custom"` | Inline runtime callable | `runtime.py::Runtime.stream_writer`, `types.py::StreamWriter` | Arbitrary payloads pushed synchronously from inside a node or task via `StreamWriter` (no-op unless `"custom"` is active). |

## Under the Hood

??? info "Under the hood: Zero-worker queue wakeups in SyncQueue and AsyncQueue"
    Standard blocking queues cannot wake `concurrent.futures.wait()` without dedicating a thread-pool worker to block on `queue.get()`. `libs/langgraph/langgraph/_internal/_queue.py::SyncQueue.waiter` instead returns a `concurrent.futures.Future[None]` stored in `self._waiters` and resolved directly inside `SyncQueue.put()`, while `AsyncQueue.wait()` awaits an internal getter future without consuming the queued item. When `"messages"`, `"tools"`, `"custom"`, `subgraphs=True`, or `stream_eager=True` is active, `PregelRunner.tick()` (`libs/langgraph/langgraph/pregel/_runner.py::PregelRunner.tick`) and `atick()` include that waiter in their `FIRST_COMPLETED` wait set (`task is None`) and yield to `_output()` on every queue push.

    ```python
    # libs/langgraph/langgraph/pregel/_runner.py (PregelRunner.tick)
    if get_waiter is not None:
        futures[get_waiter()] = None  # (1)!
    # ...
    while len(futures) > (1 if get_waiter is not None else 0):
        done, inflight = concurrent.futures.wait(
            futures, return_when=concurrent.futures.FIRST_COMPLETED,
        )
        for fut in done:
            task = futures.pop(fut)
            if task is None:
                if inflight and get_waiter is not None:
                    futures[get_waiter()] = None  # (2)!
    ```

    1. Mapping the queue waiter future to `None` distinguishes queue wakeups from `PregelExecutableTask` futures in `FuturesDict`.
    2. When `stream.put()` resolves the waiter while tasks remain in flight, `tick()` rearms a fresh waiter and yields to drain `_output()`.

??? info "Under the hood: LLM message chunks vs. tool execution lifecycle events"
    `stream_mode="messages"` and `stream_mode="tools"` observe distinct stages of model-driven tool execution. `libs/langgraph/langgraph/pregel/_messages.py::StreamMessagesHandler` hooks `on_llm_new_token`, `on_llm_end`, and `on_chain_end` to emit `(BaseMessage, metadata)` tuples—including LLM-generated `AIMessageChunk.tool_call_chunks` while the model generates arguments—and deduplicates full `BaseMessage` node outputs via `self.seen` message IDs and `self._scanned` input-list prefixes.

    When both `version="v2"` and `CONFIG_KEY_STREAM_MESSAGES_V2` are set, `StreamMessagesHandlerV2` switches to `on_stream_event` and omits `ToolMessage` node outputs. Once a tool runs, `libs/langgraph/langgraph/pregel/_tools.py::StreamToolCallHandler` hooks `on_tool_start`, `on_tool_end`, and `on_tool_error` to emit `"tool-started"`, `"tool-finished"`, and `"tool-error"` (suppressing `GraphInterrupt` and `GraphDrained`) while binding `_tool_call_writer` (`ContextVar`) for mid-execution `"tool-output-delta"` events.

    ```python
    # libs/langgraph/langgraph/pregel/_tools.py (StreamToolCallHandler._start)
    def writer(delta: Any) -> None:
        self.stream((
            ns, "tools",
            {"event": "tool-output-delta", "tool_call_id": tool_call_id, "delta": delta},
        ))

    token = _tool_call_writer.set(writer)  # (1)!
    self._run_to_call[run_id] = (ns, tool_call_id, token)
    payload: dict[str, Any] = {
        "event": "tool-started", "tool_call_id": tool_call_id, "tool_name": tool_name,
    }
    # ...
    self.stream((ns, "tools", payload))  # (2)!
    ```

    1. `_tool_call_writer` stores a per-call closure in a `ContextVar`, reset via `token` in `_end()` or `_error()`.
    2. `StreamToolCallHandler` correlates `"tool-started"`, `"tool-finished"`, and `"tool-error"` callbacks across `run_id` while keying every `ToolsPayload` by `tool_call_id`.

??? info "Under the hood: DuplexStream multiplexing and custom StreamWriter scoping"
    When a nested `PregelLoop` initializes with `CONFIG_KEY_STREAM` present in `config["configurable"]`, `PregelLoop.__init__()` wraps the local and inherited `StreamProtocol` instances in `libs/langgraph/langgraph/pregel/_loop.py::DuplexStream`, forwarding each `StreamChunk` to every sink whose `modes` set includes `chunk[1]`. For `stream_mode="custom"`, `Pregel.stream()` and `Pregel.astream()` bind `Runtime.stream_writer` to a closure that reads `get_config()["configurable"]["checkpoint_ns"]`, strips the running task's trailing segment (`split("|")[:-1]`), and enqueues `(ns, "custom", payload)`. In `astream()`, both `stream_writer` and callback handlers enqueue via `aioloop.call_soon_threadsafe(stream.put_nowait, ...)` so sync nodes running on worker threads safely wake the event loop's `AsyncQueue`.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Streaming — Internals](internals.md) for the symbol-to-file source map, `StreamProtocol`, `StreamPart`, and queue data structures and invariants, and the step-by-step execution trace from producers through `_output()`.
