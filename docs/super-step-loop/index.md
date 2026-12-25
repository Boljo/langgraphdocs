# The Super-Step Loop

`PregelLoop` and `PregelRunner` (`libs/langgraph/langgraph/pregel/`) execute `PregelNode` actors across discrete Plan–Execute–Update super-steps. Within a super-step, concurrent tasks read immutable **Channels** and buffer outputs into isolated task-local deques so sibling tasks never observe mid-step writes. State mutations and version advances occur exclusively at the inter-step barrier.

## Conceptual Model

Upon entry, `PregelLoop._first` maps initial graph input into versioned channels, establishing baseline state before `step = 0`. Each subsequent tick plans triggered `(PULL, name)` tasks, runs bound node logic and writers against isolated buffers, and commits all writes atomically at the barrier until quiescent exit or termination.

```mermaid
flowchart TD
    Init["Loop Entry (_first & map_input)"] --> Ch["Versioned Channels (BaseChannel)"]
    Ch --> Plan["1. Plan (prepare_next_tasks)"]
    Plan -->|"no tasks / limit / drain"| Done["Exit (done / out_of_steps / draining)"]
    Plan -->|"triggered PULL tasks"| Exec["2. Execute (PregelRunner.tick)"]
    Exec -->|"ChannelWrite"| Buf["Task-Local Writes (task.writes)"]
    Buf -.->|"ChannelRead(fresh=True)"| Read["Intra-Task Read (local_read)"]
    Read -.->|"isolated overlay"| Exec
    Buf -->|"super-step barrier"| Upd["3. Update (apply_writes)"]
    Upd -->|"consume, update, finish"| Ch
```

## Core Mechanism

Within the `Pregel` runtime (**Architecture Overview**), each actor is wrapped in a `PregelNode` container (`libs/langgraph/langgraph/pregel/_read.py`) holding `triggers`, `channels`, an optional input `mapper`, a `bound` runnable, and trailing `writers`. Accessing `PregelNode.node` coalesces trailing consecutive `ChannelWrite` instances via `flat_writers` and chains `bound` with those writers in a `RunnableSeq`. During execution, `ChannelRead.do_read` (`CONFIG_KEY_READ`) reads subscribed or `fresh=True` state, while `ChannelWrite` (`_write.py`) stages resolved `(channel, value)` updates into the task-local buffer via `CONFIG_KEY_SEND`.

`SyncPregelLoop` and `AsyncPregelLoop` (`_loop.py`) run inside `BackgroundExecutor` or `AsyncBackgroundExecutor` (`_executor.py`), tracking `channel_values`, `channel_versions`, and `versions_seen` in `empty_checkpoint()` with `increment` versioning when no **Checkpointing and Persistence** saver is configured. Each step pairs `loop.tick()` planning with `PregelRunner.tick` / `atick` (`_runner.py`) execution and `loop.after_tick()` barrier updates; dynamic `(PUSH, ...)` scheduling and suspension defer to **Send and Command**, **Functional API**, and **Interrupts, Replay, and Resume**. Once `loop.tick()` returns `False`, `Pregel.stream` / `astream` returns on `status="done"`, raises `GraphRecursionError` on `"out_of_steps"`, or raises `GraphDrained` on `RunControl` `"draining"`.

```python
# libs/langgraph/langgraph/pregel/main.py (Pregel.stream)
with SyncPregelLoop(  # (1)!
    input,
    stream=StreamProtocol(stream.put, stream_modes),
    config=config,
    # ...
    nodes=self.nodes,
    specs=self.channels,
    trigger_to_nodes=self.trigger_to_nodes,
) as loop:
    # ...
    while loop.tick():  # (2)!
        for task in loop.match_cached_writes():
            loop.put_writes(task.id, task.writes, cached=True)
        for _ in runner.tick(  # (3)!
            [t for t in loop.tasks.values() if not t.writes],
            timeout=self.step_timeout,
            get_waiter=get_waiter,
            schedule_task=loop.accept_push,
        ):
            # emit queued stream chunks via _output(...)
            ...
        loop.after_tick()  # (4)!
```

1. Entering `SyncPregelLoop` starts `BackgroundExecutor`, hydrates channels, and runs `_first` to apply `map_input` writes before `step = 0`.
2. `PregelLoop.tick` checks `step > stop`, runs `prepare_next_tasks`, and returns `False` if `tasks` is empty or `control.drain_requested` holds.
3. `PregelRunner.tick` runs uncached `PregelExecutableTask` instances in isolation and calls `commit` to stage task writes via `loop.put_writes`.
4. `PregelLoop.after_tick` invokes `apply_writes` to mutate channels in deterministic path order and advance `channel_versions`, then increments `loop.step` in `_put_checkpoint`.

| Phase / Primitive | Backing Symbols | Runtime Semantics |
| :--- | :--- | :--- |
| **Actor Wiring** | `PregelNode`, `ChannelRead`, `ChannelWrite` | Chains `bound` with coalesced `flat_writers`; reads via `CONFIG_KEY_READ` and stages writes via `CONFIG_KEY_SEND`. |
| **Loop Bootstrap** | `SyncPregelLoop.__enter__`, `PregelLoop._first` | Hydrates channels from `empty_checkpoint()`, maps input via `map_input`, and sets `stop = step + recursion_limit + 1`. |
| **1. Plan** | `PregelLoop.tick`, `prepare_next_tasks`, `_triggers` | Filters `trigger_to_nodes`, tests `channel_versions > versions_seen`, hashes `xxh3_128_hexdigest` task IDs, and builds `PregelScratchpad`. |
| **2. Execute** | `PregelRunner.tick` / `atick`, `FuturesDict` | Runs single tasks inline or dispatches concurrent tasks to `BackgroundExecutor` / `AsyncBackgroundExecutor` with isolated `task.writes` deques. |
| **Fresh Local Read** | `ChannelRead.do_read(fresh=True)`, `local_read` | Clones channels via `copy()` and overlays only the active task's uncommitted `task.writes` for trailing writers. |
| **Task Commit** | `PregelRunner.commit`, `PregelLoop.put_writes` | Appends `(NO_WRITES, None)` when only control writes exist and records `(task_id, channel, value)` pending writes. |
| **3. Update** | `PregelLoop.after_tick`, `apply_writes` | Sorts tasks by `writes_sort_key`, updates `versions_seen`, and runs `consume()`, `update()`, `update(())`, and tentative `finish()`. |
| **Termination** | `status` (`"done"`, `"out_of_steps"`, `"draining"`) | Completes when `tasks` is empty, raises `GraphRecursionError` past `stop`, or raises `GraphDrained` on `RunControl` drain. |

## Under the Hood

??? info "Under the hood: Version-gated trigger scheduling and deterministic task IDs"
    `libs/langgraph/langgraph/pregel/_algo.py::prepare_next_tasks` narrows candidate `(PULL, name)` nodes by intersecting `updated_channels` from the prior barrier with `trigger_to_nodes`, sorting matching node names deterministically. For each candidate, `prepare_single_task` invokes `_triggers` to compare `checkpoint["channel_versions"]` against `checkpoint["versions_seen"][name]`; a node schedules only when at least one trigger channel is available and holds a version strictly greater than the node last observed. Scheduled tasks receive a deterministic `xxh3_128_hexdigest` UUID (`_xxhash_str` over `checkpoint["id"]`, namespace, `step`, node name, `PULL`, and sorted triggers) plus a task-scoped `PregelScratchpad` carrying `step` and `stop` counters.

    ```python
    # libs/langgraph/langgraph/pregel/_algo.py (_triggers)
    if seen is None:
        for chan in proc.triggers:
            if channels[chan].is_available():
                return True
    else:
        for chan in proc.triggers:
            if channels[chan].is_available() and versions.get(
                chan, null_version
            ) > seen.get(chan, null_version):  # (1)!
                return True
    return False
    ```

    1. Comparing monotonic channel versions against per-node `versions_seen` prevents re-triggering a node on unchanged persistent channels while firing whenever any trigger channel advances.

??? info "Under the hood: Task-local write isolation, ChannelWrite sentinels, and fresh reads"
    `prepare_single_task` allocates an isolated `writes: deque[tuple[str, Any]]` per `PregelExecutableTask`, binding `writes.extend` to `CONFIG_KEY_SEND` and `partial(local_read, ...)` to `CONFIG_KEY_READ`. `libs/langgraph/langgraph/pregel/_runner.py::PregelRunner.tick` (and `atick`) runs a single task inline when `timeout` and `get_waiter` are `None`, or dispatches tasks through `FuturesDict` on `BackgroundExecutor` / `AsyncBackgroundExecutor` and calls `PregelRunner.commit` via `FuturesDict.on_done`. Mid-step, `ChannelWrite._write` / `_awrite` (`_write.py`) substitutes `PASSTHROUGH` with the upstream output before `do_write` / `_assemble_writes` resolves `ChannelWriteEntry` and `ChannelWriteTupleEntry` payloads (dropping `SKIP_WRITE`) into `task.writes`, while `ChannelRead.do_read(..., fresh=True)` overlays only that task's writes onto `copy()`-cloned channels in `_algo.py::local_read`.

    ```python
    # libs/langgraph/langgraph/pregel/_algo.py (local_read)
    if fresh:
        local_channels: dict[str, BaseChannel] = {}
        for k in channels:
            cc = channels[k].copy()  # (1)!
            cc.update(updated[k])
            local_channels[k] = cc
        values = read_channels(local_channels, select)
    else:
        values = read_channels(channels, select)
    ```

    1. Cloning each `BaseChannel` before applying `updated[k]` lets trailing writers inspect the active node's uncommitted output without exposing it to concurrent sibling tasks.

??? info "Under the hood: Deterministic barrier commit and tentative finish in apply_writes"
    At the end of a super-step, `libs/langgraph/langgraph/pregel/_loop.py::PregelLoop.after_tick` delegates to `_algo.py::apply_writes`, which sorts completed tasks by `writes_sort_key(task_path_str(t.path))` so thread or coroutine completion order never alters channel update order. `apply_writes` records current trigger versions into `checkpoint["versions_seen"][task.name]`, computes one monotonic `next_version` via `get_next_version` (`increment` in memory), calls `consume()` on read trigger channels, and groups non-reserved writes by channel to invoke `channel.update(vals)`. Finally, when `bump_step` is true, `apply_writes` notifies untouched available channels with `update(())` (clearing transient `EphemeralValue` triggers) and, if `updated_channels.isdisjoint(trigger_to_nodes)`, invokes `finish()` across all channels so deferred barriers can unlock a final super-step.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [The Super-Step Loop — Internals](internals.md) for the symbol-to-file source map, `PregelExecutableTask` and version-tracking invariants, and the step-by-step Plan–Execute–Update method call trace.
