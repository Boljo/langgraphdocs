# Subgraphs — Internals

[← Subgraphs](index.md)

Static subgraph discovery, hierarchical `checkpoint_ns` addressing, checkpointer lending, `ReplayState` time-travel cursors, `GraphBubbleUp` propagation (`GraphInterrupt` and `ParentCommand`), and `DuplexStream` forwarding span `libs/langgraph/langgraph/pregel/` (`main.py`, `_utils.py`, `_loop.py`, `_algo.py`, `_retry.py`, `_read.py`) and `libs/langgraph/langgraph/_internal/` (`_config.py`, `_replay.py`, `_constants.py`).

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `find_subgraph_pregel`, `get_function_nonlocals` | `libs/langgraph/langgraph/pregel/_utils.py` | Unwraps `Runnable` chains, closures, globals, and bytecode attribute loads to populate `PregelNode.subgraphs` when `checkpointer is not False`. |
| `Pregel.get_subgraphs`, `_subgraph_for_namespace` | `libs/langgraph/langgraph/pregel/main.py` | Walks `PregelNode.subgraphs` across `NS_SEP` (`"|"`) segments to route namespaced `get_state`, `get_state_history`, and `bulk_update_state` calls. |
| `Pregel._resolve_checkpointer`, `_own_checkpoint_config` | `libs/langgraph/langgraph/pregel/main.py` | Resolves `Checkpointer` (`False`, lent `CONFIG_KEY_CHECKPOINTER`, `True`, or saver) and strips `:task_id` suffixes when `checkpointer=True`. |
| `Pregel._prepare_state_snapshot` | `libs/langgraph/langgraph/pregel/main.py` | Attaches child `RunnableConfig` pointers (`subgraphs=False`) or hydrated recursive `StateSnapshot` trees (`subgraphs=True`) to `PregelTask.state`. |
| `recast_checkpoint_ns`, `patch_checkpoint_map` | `libs/langgraph/langgraph/_internal/_config.py` | Strips `:task_id` suffixes and numeric counter segments from `checkpoint_ns`, and merges `CheckpointMetadata["parents"]` into `checkpoint_map`. |
| `ensure_config` | `libs/langgraph/langgraph/_internal/_config.py` | Inherits ambient `var_child_runnable_config` for imperative child calls unless explicit `_CHECKPOINT_COORDINATE_KEYS` reset `configurable`. |
| `ReplayState` | `libs/langgraph/langgraph/_internal/_replay.py` | Cursor under `CONFIG_KEY_REPLAY_STATE` that loads a child's pre-replay checkpoint via `before` on first visit and `get_tuple` on later loop visits. |
| `PregelLoop.__init__`, `_first`, `_suppress_interrupt` | `libs/langgraph/langgraph/pregel/_loop.py` | Appends `subgraph_counter()` segments, wraps `CONFIG_KEY_STREAM` in `DuplexStream`, honors `CONFIG_KEY_RESUMING`, and propagates nested `GraphInterrupt`. |
| `DuplexStream` | `libs/langgraph/langgraph/pregel/_loop.py` | Multiplexes `(checkpoint_ns, mode, payload)` `StreamChunk` tuples across child and parent `StreamProtocol` sinks by unioning active `modes`. |
| `ParentCommand`, `_control_branch` | `libs/langgraph/langgraph/errors.py`, `libs/langgraph/langgraph/graph/state.py` | Raises `ParentCommand(GraphBubbleUp)` when a compiled `StateGraph` node returns `Command(graph=Command.PARENT, ...)`. |
| `run_with_retry`, `_checkpoint_ns_for_parent_command` | `libs/langgraph/langgraph/pregel/_retry.py` | Rewrites `Command.PARENT` to the enclosing parent task's `checkpoint_ns` and invokes the target ancestor task's `writers`. |

## Data Structures, Types, and Invariants

Subgraph state isolation, time-travel replay, and stream forwarding rely on
`Checkpointer` resolution in `Pregel`, a shared `ReplayState` cursor, and
`PregelLoop` initialization hooks (**Checkpointing and Persistence**,
**Interrupts, Replay, and Resume**).

```python
# libs/langgraph/langgraph/types.py & libs/langgraph/langgraph/pregel/main.py
Checkpointer = None | bool | BaseCheckpointSaver  # (1)!

def _resolve_checkpointer(self, config: RunnableConfig) -> BaseCheckpointSaver | None:
    if self.checkpointer is False:
        return None  # (2)!
    conf = config.get(CONF, {})
    if CONFIG_KEY_CHECKPOINTER in conf:
        checkpointer = conf[CONFIG_KEY_CHECKPOINTER]  # (3)!
    elif self.checkpointer is True:
        raise RuntimeError("checkpointer=True cannot be used for root graphs.")
    else:
        checkpointer = self.checkpointer
    if isinstance(checkpointer, BaseCheckpointSaver):
        checkpointer = self._apply_checkpointer_allowlist(checkpointer)
    return checkpointer

def _own_checkpoint_config(self, config: RunnableConfig) -> RunnableConfig:
    if self.checkpointer is not True:
        return config
    ns = config[CONF].get(CONFIG_KEY_CHECKPOINT_NS, "")
    return patch_configurable(
        config,
        {CONFIG_KEY_CHECKPOINT_NS: NS_SEP.join(part.split(NS_END)[0] for part in ns.split(NS_SEP))},  # (4)!
    )
```

1. `None` borrows the parent saver per task invocation, `True` enables persistent thread-scoped child history, and `False` disables child persistence.
2. `checkpointer=False` suppresses any lent saver and excludes the child from `find_subgraph_pregel` discovery.
3. `CONFIG_KEY_CHECKPOINTER` (`"__pregel_checkpointer"`) lends the parent saver while applying the child's msgpack allowlist.
4. For `checkpointer=True`, stripping `:<task_id>` (`NS_END = ":"`) while preserving numeric `|<cnt>` segments maintains cross-turn child memory per call site.

```python
# libs/langgraph/langgraph/_internal/_replay.py
class ReplayState:
    __slots__ = ("checkpoint_id", "_visited_ns")

    def __init__(self, checkpoint_id: str) -> None:
        self.checkpoint_id = checkpoint_id  # (1)!
        self._visited_ns: set[str] = set()

    def _is_first_visit(self, checkpoint_ns: str) -> bool:
        stable_ns = (
            checkpoint_ns.rsplit(NS_END, 1)[0] if NS_END in checkpoint_ns else checkpoint_ns  # (2)!
        )
        if stable_ns in self._visited_ns:
            return False
        self._visited_ns.add(stable_ns)
        return True

    def get_checkpoint(self, checkpoint_ns: str, checkpointer: BaseCheckpointSaver, checkpoint_config: RunnableConfig) -> CheckpointTuple | None:
        if self._is_first_visit(checkpoint_ns):
            for saved in checkpointer.list(checkpoint_config, before={"configurable": {"checkpoint_id": self.checkpoint_id}}, limit=1):  # (3)!
                return saved
            return None
        return checkpointer.get_tuple(checkpoint_config)  # (4)!
```

1. Stores the `before`-bound `checkpoint_id` of the replaying ancestor (or a fork's parent ID when `source` is `"update"` or `"fork"`).
2. Drops the trailing `:task_id` so repeated loop calls to one subgraph share a single `_visited_ns` entry across super-steps.
3. First visit queries `checkpointer.list(..., before=..., limit=1)` to restore child state predating the replay point.
4. Subsequent visits in later super-steps read the latest tuple via `get_tuple` so newly written child checkpoints advance.

```python
# libs/langgraph/langgraph/pregel/_loop.py
def DuplexStream(*streams: StreamProtocol) -> StreamProtocol:
    def __call__(value: StreamChunk) -> None:
        for stream in streams:
            if value[1] in stream.modes:
                stream(value)
    return StreamProtocol(__call__, {mode for s in streams for mode in s.modes})  # (1)!

# Inside PregelLoop.__init__:
self.is_nested = CONFIG_KEY_TASK_ID in self.config.get(CONF, {})  # (2)!
# ...
if self.stream is not None and CONFIG_KEY_STREAM in config[CONF]:
    self.stream = DuplexStream(self.stream, config[CONF][CONFIG_KEY_STREAM])
scratchpad: PregelScratchpad | None = config[CONF].get(CONFIG_KEY_SCRATCHPAD)
if isinstance(scratchpad, PregelScratchpad):
    if cnt := scratchpad.subgraph_counter():  # (3)!
        self.config = patch_configurable(
            self.config,
            {CONFIG_KEY_CHECKPOINT_NS: NS_SEP.join((config[CONF][CONFIG_KEY_CHECKPOINT_NS], str(cnt)))},
        )
```

1. Unions active `StreamMode` sets across local and parent sinks so `PregelLoop._emit` dispatches child chunks to both consumers (**Streaming**).
2. Detects nested task execution via `CONFIG_KEY_TASK_ID`; non-nested runs carrying a non-empty `checkpoint_ns` reset both `checkpoint_ns` and `checkpoint_id`.
3. Disambiguates sequential imperative subgraph calls within one parent task by appending `"|1"`, `"|2"`, and so on after call `0`.

These structures enforce three hierarchical execution invariants:

- **Hierarchical `checkpoint_ns` & Recasting**: `StateGraph.add_node` forbids `NS_SEP` (`"|"`) and `NS_END` (`":"`) in node names (`graph/state.py`), keeping `"<node>:<task_id>"` frames unambiguous. Unlike `_own_checkpoint_config`, `recast_checkpoint_ns` (`_internal/_config.py`) strips both `:task_id` suffixes and `.isdigit()` counter segments to recover static `"parent|child"` paths for `get_subgraphs`.
- **Mounted vs. Imperative Discovery**: `PregelNode.__init__` (`pregel/_read.py`) calls `find_subgraph_pregel` to inspect mounted `PregelProtocol` runnables and walk `RunnableCallable` closures, globals, and `LOAD_GLOBAL` / `LOAD_DEREF` / `LOAD_ATTR` / `LOAD_METHOD` bytecode via `get_function_nonlocals` (`pregel/_utils.py`), short-circuiting bytecode scans when all captured cells and referenced globals have exact types in `_LEAF_TYPES`. Imperative calls inherit `var_child_runnable_config` via `ensure_config` unless explicit `_CHECKPOINT_COORDINATE_KEYS` reset `configurable`.
- **Nested Drain Deferral**: Nested loops with `checkpointer is None` or `durability == "exit"` skip cooperative `RunControl` draining in `PregelLoop.tick` so the parent drains at its own durable boundary (**The Super-Step Loop**).

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant PL as "Parent PregelLoop"
    participant A as "_algo.py::prepare_single_task"
    participant PR as "Parent PregelRunner"
    participant R as "_retry.py::run_with_retry"
    participant CP as "Child Pregel.stream"
    participant CL as "Child PregelLoop"
    participant S as "BaseCheckpointSaver"

    PL->>A: "task_checkpoint_ns + checkpoint_map"
    PR->>R: "run_with_retry(task)"
    R->>CP: "invoke(input, task.config)"
    CP->>CP: "_resolve_checkpointer()"
    CP->>CL: "init (subgraph_counter, DuplexStream)"
    CL->>S: "get_tuple() or ReplayState"
    CL-->>PL: "DuplexStream((checkpoint_ns, mode, v))"
    alt "Child raises GraphInterrupt"
        CL-->>R: "GraphInterrupt (is_nested=True)"
        R-->>PR: "commit(INTERRUPT) + bubble up"
    else "Child raises ParentCommand"
        CL-->>R: "ParentCommand -> task.writers"
    end
```

1. **Parent Task Config Assembly** (`pregel/_algo.py::prepare_single_task`): Formats `task_checkpoint_ns = f"{checkpoint_ns}:{task_id}"` and injects `CONFIG_KEY_TASK_ID`, `CONFIG_KEY_CHECKPOINTER`, `CONFIG_KEY_SCRATCHPAD`, and `checkpoint_map = {**parent_map, parent_ns: checkpoint["id"]}` into `task.config["configurable"]`. When `subgraphs=True`, parent `Pregel.stream` (`pregel/main.py`) also attaches `CONFIG_KEY_STREAM` and arms the queue waiter.
2. **Child Entry & Saver Resolution** (`pregel/main.py::Pregel.stream`): Defaults `stream_mode` to `"values"` when `CONFIG_KEY_TASK_ID` is present and `stream_mode` is `None`. `Pregel._defaults` resolves the saver via `_resolve_checkpointer`, and `_own_checkpoint_config` strips `:task_id` segments when `self.checkpointer is True`.
3. **Loop Init & `DuplexStream` Wrapping** (`pregel/_loop.py::PregelLoop.__init__`): Sets `is_nested = True`, appends `f"|{cnt}"` from `scratchpad.subgraph_counter()` when `cnt > 0`, and splits `checkpoint_ns` into a tuple. When `CONFIG_KEY_STREAM` is present, `DuplexStream` tees child `StreamChunk` tuples into the parent stream queue.
4. **Checkpoint & `ReplayState` Hydration** (`pregel/_loop.py::SyncPregelLoop.__enter__`): Fetches the checkpoint pinned onto `checkpoint_config` by `PregelLoop.__init__` from `checkpoint_map`, or queries `ReplayState.get_checkpoint` under `CONFIG_KEY_REPLAY_STATE` while popping `CONFIG_KEY_RESUMING` so `_first` re-applies input. Normal runs load the latest tuple via `checkpointer.get_tuple` (`AsyncPregelLoop.__aenter__` / `aget_tuple` in async mode).
5. **Nested Resume Detection** (`pregel/_loop.py::PregelLoop._first`): Because a resuming parent re-invokes its node with state or `Send` input rather than `Command`, `_first` checks `configurable.get(CONFIG_KEY_RESUMING)` alongside non-empty `channel_versions`. When resuming, `_first` skips `map_input` to preserve `checkpoint_pending_writes` so `tick()` restores finished sibling writes via `_reapply_writes_to_succeeded_nodes` and resolves inherited `CONFIG_KEY_RESUME_MAP` entries in `_algo.py::_scratchpad`.
6. **Nested `GraphInterrupt` Escape** (`pregel/_loop.py::PregelLoop._suppress_interrupt`): On child `interrupt()`, `PregelRunner.commit` (`pregel/_runner.py`) records `(INTERRUPT, ...)` writes under the child `checkpoint_ns`, and `_suppress_interrupt` flushes `durability == "exit"` state before letting `GraphInterrupt` escape (`is_nested=True`). Each enclosing `PregelRunner.commit` records `INTERRUPT` on its parent task until the root loop suppresses the exception.
7. **`ParentCommand` Rewriting & Delivery** (`pregel/_retry.py::run_with_retry`): Returning `Command(graph=Command.PARENT, ...)` raises `ParentCommand` in `graph/state.py::_control_branch`, bypassing `RetryPolicy` and `node_error_handler_map` (**Send and Command**, **Retries, Caching, and Timeouts**). The child retry wrapper rewrites `cmd.graph` via `_checkpoint_ns_for_parent_command(ns)` and re-raises until the matching parent task runs `task.writers`.

??? info "Under the hood: ParentCommand namespace rewriting across numeric call counters"
    `_checkpoint_ns_for_parent_command` (`libs/langgraph/langgraph/pregel/_retry.py`) computes the target parent task namespace from the raising child task's `checkpoint_ns` (such as `"parent_node:t1|1|child_node:t2"`). Because `PregelLoop.__init__` inserts purely numeric segments (`"|1"`) when one parent task calls multiple subgraphs, popping a single `"|"` segment would leave `"parent_node:t1|1"` and fail to match the parent task's `ns` (`"parent_node:t1"`).

    ```python
    # libs/langgraph/langgraph/pregel/_retry.py
    def _checkpoint_ns_for_parent_command(ns: str) -> str:
        parts = ns.split(NS_SEP)
        while parts and parts[-1].isdigit():
            parts.pop()  # (1)!
        if parts:
            parts.pop()
        while parts and parts[-1].isdigit():
            parts.pop()
        return NS_SEP.join(parts)

    # Inside run_with_retry / arun_with_retry (except ParentCommand as exc):
    if cmd.graph in (ns, recast_checkpoint_ns(ns), task.name):  # (2)!
        for w in task.writers:
            w.invoke(cmd, config)
    ```

    1. Strips trailing numeric `subgraph_counter` selectors on both the child frame and the enclosing parent frame around popping the child `node:task_id` segment.
    2. Matches exact `ns` (for rewritten `Command.PARENT`) as well as `recast_checkpoint_ns(ns)` or `task.name` (when `Command.graph` explicitly names an ancestor subgraph).

??? info "Under the hood: Retry-driven CONFIG_KEY_RESUMING and callback stream isolation"
    When a parent node fails transiently *after* an imperative child graph already persisted checkpoints, `run_with_retry` / `arun_with_retry` (`libs/langgraph/langgraph/pregel/_retry.py`) patches `CONFIG_KEY_RESUMING: True` onto the task config and resets `scratchpad.interrupt_counter` before the next attempt. On retry, child subgraphs with a checkpointer resume from their saved state instead of re-running completed child super-steps from scratch. Conversely, if an imperative child graph is invoked with its own explicit `thread_id`, `ensure_config` drops `CONFIG_KEY_TASK_ID` and `Pregel.stream` (`libs/langgraph/langgraph/pregel/main.py`) filters out inherited `StreamMessagesHandler` and `StreamToolCallHandler` callbacks whose `subgraphs` flag is `False` (`_streams_only_its_graph`), preventing an independent child's root `()` events from leaking into the parent's non-subgraph stream.

??? info "Under the hood: Recursive StateSnapshot hydration and namespaced update_state"
    `Pregel._prepare_state_snapshot` (`libs/langgraph/langgraph/pregel/main.py`) cross-references scheduled `next_tasks` against `dict(self.get_subgraphs())` and constructs each child's `task_ns` (`f"{task.name}:{task.id}"`, prefixed with `f"{parent_ns}|"` when `parent_ns` is non-empty). When `get_state(..., subgraphs=False)` runs, `PregelTask.state` stores only a stub `RunnableConfig` containing `thread_id` and `checkpoint_ns`; when `subgraphs=True`, it lends `CONFIG_KEY_CHECKPOINTER: saver` and calls `subgraphs[task.name].get_state(config, subgraphs=True)` recursively. Direct calls to `root.get_state(config)` or `root.bulk_update_state(config, ...)` carrying a non-empty `checkpoint_ns` resolve the target child via `_subgraph_for_namespace(..., for_update=...)` using `recast_checkpoint_ns`, raising `ValueError` when `for_update=True` if `get_subgraphs(namespace=recast, recurse=True)` finds no matching subgraph so parent channel writers never corrupt child state.
