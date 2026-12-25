# The Super-Step Loop — Internals

[← The Super-Step Loop](index.md)

The Bulk Synchronous Parallel (BSP) actor container, task planner, concurrent runner, and
barrier commit loop span `libs/langgraph/langgraph/pregel/` (`_read.py`, `_write.py`,
`_loop.py`, `_algo.py`, `_runner.py`, `_executor.py`, `_checkpoint.py`),
`libs/langgraph/langgraph/types.py`, and `libs/langgraph/langgraph/_internal/_scratchpad.py`.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `PregelNode` | `libs/langgraph/langgraph/pregel/_read.py` | Actor specification holding `triggers`, `channels`, `mapper`, `bound`, `writers`, and cached `flat_writers` / `node` pipelines. |
| `ChannelRead` | `libs/langgraph/langgraph/pregel/_read.py` | `RunnableCallable` and static `do_read()` helper reading channel state via `CONFIG_KEY_READ` with optional `fresh=True` overlay. |
| `ChannelWrite`, `_assemble_writes` | `libs/langgraph/langgraph/pregel/_write.py` | `RunnableCallable` and static `do_write()` helper resolving `ChannelWriteEntry` and `ChannelWriteTupleEntry` items into `CONFIG_KEY_SEND`. |
| `PregelExecutableTask` | `libs/langgraph/langgraph/types.py` | Frozen per-step task record pairing `proc`, mapped input, isolated `writes` deque, deterministic `id`, and `path`. |
| `PregelLoop`, `SyncPregelLoop`, `AsyncPregelLoop` | `libs/langgraph/langgraph/pregel/_loop.py` | Context-managed state machine driving `_first()` input mapping, `tick()` planning, `put_writes()`, and `after_tick()` barrier commits. |
| `prepare_next_tasks`, `prepare_single_task` | `libs/langgraph/langgraph/pregel/_algo.py` | Plans each super-step's task dictionary by intersecting `updated_channels` with `trigger_to_nodes` and building `PregelExecutableTask` records. |
| `_triggers`, `increment` | `libs/langgraph/langgraph/pregel/_algo.py` | Evaluates `channel_versions[chan] > versions_seen[name][chan]` predicates and provides default monotonic integer version increments. |
| `local_read` | `libs/langgraph/langgraph/pregel/_algo.py` | Task-scoped reader bound to `CONFIG_KEY_READ` that reads frozen channels or overlays uncommitted `task.writes` onto copied channels. |
| `apply_writes` | `libs/langgraph/langgraph/pregel/_algo.py` | Sorts completed tasks by path, updates `versions_seen`, consumes triggers, folds grouped writes into `BaseChannel.update()`, and runs `finish()`. |
| `PregelRunner`, `FuturesDict` | `libs/langgraph/langgraph/pregel/_runner.py` | Dispatches ready tasks inline or concurrently, commits writes on future completion, and coordinates cancellation via `_panic_or_proceed()`. |
| `BackgroundExecutor`, `AsyncBackgroundExecutor` | `libs/langgraph/langgraph/pregel/_executor.py` | Context-propagating thread-pool and `asyncio` task executors enforcing `max_concurrency` limits and structured exit cleanup. |

## Data Structures, Types, and Invariants

`PregelNode` decouples trigger subscriptions and input projection from the executable
`RunnableSeq` so the planner can inspect channel dependencies before instantiating tasks.
During `tick()`, `prepare_single_task()` lowers each triggered `PregelNode` into a frozen
`PregelExecutableTask` with an isolated write deque, and `apply_writes()` reconciles all
buffers at the barrier against the `Checkpoint` dict from `_checkpoint.py::empty_checkpoint`.

```python
class PregelNode:
    channels: str | list[str]
    triggers: list[str]  # (1)!
    mapper: Callable[[Any], Any] | None
    writers: list[Runnable]
    bound: Runnable[Any, Any]
    # ...

    @cached_property
    def flat_writers(self) -> list[Runnable]:  # (2)!
        writers = self.writers.copy()
        while (
            len(writers) > 1
            and isinstance(writers[-1], ChannelWrite)
            and isinstance(writers[-2], ChannelWrite)
        ):
            writers[-2] = ChannelWrite(writes=writers[-2].writes + writers[-1].writes)
            writers.pop()
        return writers

    @cached_property
    def node(self) -> Runnable[Any, Any] | None:  # (3)!
        writers = self.flat_writers
        # ... handles DEFAULT_BOUND and empty-writers short-circuits ...
        return RunnableSeq(self.bound, *writers, trace_policy=self.trace_policy)
```

1. `triggers` lists channels whose version bumps schedule the actor; `channels` selects values passed to `bound`.
2. `flat_writers` merges trailing consecutive `ChannelWrite` objects into one write step without mutating `self.writers`.
3. `node` composes `self.bound` and `flat_writers` into the `RunnableSeq` stored on `PregelExecutableTask.proc`.

```python
@dataclass(weakref_slot=True, slots=True, frozen=True)
class PregelExecutableTask:
    name: str
    input: Any
    proc: Runnable
    writes: deque[tuple[str, Any]]  # (1)!
    config: RunnableConfig
    triggers: Sequence[str]
    retry_policy: Sequence[RetryPolicy]
    cache_key: CacheKey | None
    id: str  # (2)!
    path: tuple[str | int | tuple, ...]
    writers: Sequence[Runnable] = ()
    subgraphs: Sequence[PregelProtocol] = ()
    timeout: TimeoutPolicy | None = None
```

1. `writes` is a task-private `deque` whose thread-safe `writes.extend` method backs `config[CONF][CONFIG_KEY_SEND]` (`"configurable"`).
2. `id` is a UUID-formatted `xxh3_128_hexdigest` (`_algo.py::_xxhash_str`), while `path` (e.g., `(PULL, name)`) governs deterministic commit order.

```python
def apply_writes(
    checkpoint: Checkpoint,
    channels: Mapping[str, BaseChannel],
    tasks: Iterable[WritesProtocol],
    get_next_version: GetNextVersion | None,
    trigger_to_nodes: Mapping[str, Sequence[str]],
) -> set[str]:
    tasks = sorted(tasks, key=lambda t: writes_sort_key(task_path_str(t.path)))  # (1)!
    bump_step = any(t.triggers for t in tasks)
    # ... update versions_seen, compute next_version, consume() triggers, group writes ...
    updated_channels: set[str] = set()
    for chan, vals in pending_writes_by_channel.items():
        if chan in channels:
            if channels[chan].update(vals) and next_version is not None:  # (2)!
                checkpoint["channel_versions"][chan] = next_version
                if channels[chan].is_available():
                    updated_channels.add(chan)
    # ... when bump_step, call update(EMPTY_SEQ) on untouched available channels ...
    if bump_step and updated_channels.isdisjoint(trigger_to_nodes):  # (3)!
        for chan in channels:
            if channels[chan].finish() and next_version is not None:
                checkpoint["channel_versions"][chan] = next_version
                if channels[chan].is_available():
                    updated_channels.add(chan)
    return updated_channels
```

1. Sorting tasks by `writes_sort_key(task_path_str(t.path))` makes channel fold order independent of thread or coroutine completion order.
2. Grouped writes per channel enter one `channels[chan].update(vals)` call and advance `channel_versions[chan]` to `next_version` when `update()` returns `True`.
3. When `updated_channels` triggers zero nodes, `finish()` notifies deferred **Channels**, adding newly available ones to `updated_channels`.

- **Trigger Monotonicity (`channel_versions` vs. `versions_seen`)**: `_algo.py::_triggers`
  schedules `(PULL, name)` only when a channel in `proc.triggers` is available and
  `channel_versions[chan] > versions_seen[name][chan]` (or `seen` is `None`). Without a
  checkpointer, `PregelLoop` tracks versions in `empty_checkpoint()` via `_algo.py::increment`.
- **Mid-Step Channel Immutability**: `ChannelWrite.do_write()` (`_write.py`) appends assembled
  `(channel, value)` tuples exclusively to the active task's `writes` deque via `CONFIG_KEY_SEND`.
  Live `BaseChannel` objects remain untouched throughout `PregelRunner.tick()` / `atick()`.
- **Task-Local Fresh Read Overlay**: `ChannelRead.do_read()` (`_read.py`) calls `CONFIG_KEY_READ`
  (`_algo.py::local_read`), reading frozen step-start channels when `fresh=False`. When
  `fresh=True`, `local_read()` clones channels via `copy()` and replays only `task.writes`.
- **Deterministic Task Identity and Scratchpad Scoping**: `prepare_single_task()` hashes
  `checkpoint["id"]`, `checkpoint_ns`, `step`, `name`, `PULL`, and sorted `triggers` via
  `_xxhash_str`. Each task gets an isolated `PregelScratchpad` (`step`, `stop`, atomic counters).

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant M as "Pregel.stream / astream"
    participant L as "PregelLoop"
    participant A as "_algo.py"
    participant R as "PregelRunner"
    participant N as "PregelNode.node"
    participant C as "BaseChannel"
    M->>L: "__enter__() -> _first() -> map_input()"
    L->>A: "apply_writes(INPUT)"
    M->>L: "tick()"
    L->>A: "prepare_next_tasks() -> _triggers()"
    A->>C: "is_available() / get()"
    M->>R: "tick(tasks) / atick(tasks)"
    R->>N: "RunnableSeq(bound, *flat_writers)"
    N->>A: "do_write() / local_read(fresh=True)"
    R->>L: "commit(task, exc) -> put_writes()"
    M->>L: "after_tick()"
    L->>A: "apply_writes(tasks)"
    A->>C: "consume(), update(vals | ()), finish()"
```

1. **Loop Entry (`__enter__` / `__aenter__` and `_first`)** (`libs/langgraph/langgraph/pregel/_loop.py`):
   Enters `BackgroundExecutor` or `AsyncBackgroundExecutor`, hydrates channels from a saved tuple or
   `empty_checkpoint()` (`metadata={"step": -2}`), and sets `step = checkpoint_metadata["step"] + 1` (`-1`)
   before `stop = step + recursion_limit + 1`. `_first()` maps initial input via `_io.py::map_input` into
   `PregelTaskWrites((), INPUT, input_writes, [])`, runs `apply_writes()`, and advances `step` to `0` (`status = "pending"`).
2. **Step Gate (`PregelLoop.tick`)** (`_loop.py`, `main.py`): Calls `_prepare_tasks_and_emit_checkpoint()`
   and returns `False` with `status = "out_of_steps"` if `self.step > self.stop` (causing `main.py` to raise
   `GraphRecursionError`). Otherwise, empty `self.tasks` exits with `status = "done"`, while
   `RunControl.drain_requested` exits with `status = "draining"` (`GraphDrained`).
3. **Task Planning (`prepare_next_tasks` and `prepare_single_task`)** (`_algo.py`): Filters
   `trigger_to_nodes` by `updated_channels` to check candidate `(PULL, name)` nodes in sorted order,
   whereas dynamic `(PUSH, ...)` paths belong to **Send and Command** and **Functional API**. When
   `_triggers()` holds, `_proc_input()` reads subscribed `channels` (cached by `input_cache_key`)
   and runs `proc.mapper`, returning `MISSING` if a single string channel is unavailable.
4. **Task Execution (`PregelRunner.tick` / `atick`)** (`_runner.py`, `_executor.py`): Runs a single
   unbuffered task inline when `len(tasks) == 1`, `timeout is None`, and `get_waiter is None`.
   Otherwise, it submits tasks to `BackgroundExecutor` (`copy_context().run`) or
   `AsyncBackgroundExecutor` (optional `max_concurrency` `asyncio.Semaphore`), waiting on
   `FIRST_COMPLETED` batches in `FuturesDict`.
5. **Actor Pipeline and Commit (`PregelNode.node` and `PregelRunner.commit`)** (`_read.py`,
   `_write.py`, `_runner.py`): Invokes `RunnableSeq(bound, *flat_writers)` to buffer writes in
   `task.writes` while intra-node `ChannelRead` steps call `local_read()`. `commit()` appends `(NO_WRITES, None)`
   for control-only tasks (or `(ERROR, exception)` on failure) and calls `PregelLoop.put_writes`,
   before `_panic_or_proceed()` cancels inflight futures on unhandled errors.
6. **Barrier Update (`PregelLoop.after_tick` and `apply_writes`)** (`_loop.py`, `_algo.py`): Copies
   current `channel_versions` for triggered channels into `versions_seen[task.name]`, computes one
   `next_version`, and calls `consume()` on triggered channels. `apply_writes()` then applies grouped
   `channel.update(vals)` and calls `update(EMPTY_SEQ)` on untouched available channels, after which
   `after_tick()` clears `checkpoint_pending_writes` and increments `self.step` in `_put_checkpoint({"source": "loop"})`.
7. **Tentative-End `finish()` and Output Capture** (`_algo.py`, `_loop.py`): If `bump_step` is true
   and `updated_channels.isdisjoint(trigger_to_nodes)`, `apply_writes()` runs `finish()` across all
   channels so newly available deferred channels trigger a follow-up step. Once a later `tick()`
   plans zero tasks, `_suppress_interrupt()` records `self.output = read_channels(self.channels, self.output_keys)`.

??? info "Under the hood: Fresh intra-task overlays in local_read"
    Downstream writers in `PregelNode.writers` often inspect state written earlier in the same
    task's `RunnableSeq` before `apply_writes()` commits at the barrier. Calling
    `ChannelRead.do_read(config, select=..., fresh=True)` invokes `local_read()`
    (`libs/langgraph/langgraph/pregel/_algo.py`) with `fresh=True`, partitioning `managed_keys`,
    grouping matching `task.writes` into `updated`, and replaying them onto cloned channels.

    ```python
    updated: dict[str, list[Any]] = defaultdict(list)
    # ... partitions managed_keys and filters matching task.writes into updated ...
    if fresh:
        local_channels: dict[str, BaseChannel] = {}
        for k in channels:
            cc = channels[k].copy()  # (1)!
            cc.update(updated[k])
            local_channels[k] = cc
        values = read_channels(local_channels, select)
    else:
        values = read_channels(channels, select)  # (2)!
    if managed_keys:
        values.update({k: managed[k].get(scratchpad) for k in managed_keys})
    return values
    ```

    1. `channels[k].copy()` isolates the temporary `cc.update(updated[k])` fold from concurrent sibling tasks and the step-start snapshot.
    2. When `fresh=False`, `read_channels()` reads immutable step-start channels directly while still resolving any `managed_keys` against `scratchpad`.

??? info "Under the hood: Consecutive writer coalescing and write sentinels"
    `PregelNode.flat_writers` (`libs/langgraph/langgraph/pregel/_read.py`) folds adjacent trailing
    `ChannelWrite` objects into a single `ChannelWrite` so `RunnableSeq` avoids extra step dispatch
    overhead. At runtime, `ChannelWrite._write` (`_write.py`) replaces `PASSTHROUGH` entries with
    the upstream `bound` return value, while `_assemble_writes()` drops `ChannelWriteEntry` items
    evaluating (directly or via `mapper`) to `SKIP_WRITE`, or to `None` when `skip_none=True`.

    `ChannelWrite.do_write()` rejects any `ChannelWriteEntry` targeting the reserved `TASKS` channel
    with `InvalidUpdateError`, restricting `TASKS` writes to `Send` entries or `ChannelWriteTupleEntry`
    `(TASKS, Send)` tuples. When a task finishes with zero non-control writes, `PregelRunner.commit()`
    appends `(NO_WRITES, None)` (`_task_status.py::CONTROL_WRITES`) so completion tracking distinguishes
    a succeeded silent task from an unexecuted one.

??? info "Under the hood: FuturesDict early stop and subsystem boundaries"
    `FuturesDict.__setitem__` (`libs/langgraph/langgraph/pregel/_runner.py`) attaches
    `FuturesDict.on_done` via `future.add_done_callback`, running `PregelRunner.commit` immediately
    as each worker finishes and waking `self.event` early if `_should_stop_others()` sees a fatal
    exception. Exceptions deriving from `GraphBubbleUp`—or routed to a node error handler via
    `_handled_exception_ids` and `_executor.py::SKIP_RERAISE_SET`—are excluded from early fatal
    cancellation and skipped during `BackgroundExecutor` / `AsyncBackgroundExecutor` exit re-raising.

    Durable write flushing and background snapshot chaining inside `PregelLoop.put_writes` and
    `_put_checkpoint` interface with **Checkpointing and Persistence**. Static breakpoints
    (`should_interrupt`), `GraphInterrupt` capture, and partial-step sibling recovery
    (`_reapply_writes_to_succeeded_nodes`) interface with **Interrupts, Replay, and Resume**.
