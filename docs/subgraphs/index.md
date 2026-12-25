# Subgraphs

A subgraph is any compiled `Pregel` instance executed inside a parent graph task, either mounted directly as a `PregelNode` runnable or invoked imperatively inside a node function.
Hierarchical execution isolates per-step state transitions while coordinating persistence, bubble-up control exceptions, and stream multiplexing across nested **The Super-Step Loop** instances.
Subgraph coordination spans `libs/langgraph/langgraph/pregel/main.py`, `_loop.py`, `_retry.py`, `_utils.py`, and `libs/langgraph/langgraph/_internal/`.

## Conceptual Model

When a parent task executes a child `Pregel`, it passes a task-scoped `RunnableConfig` carrying a hierarchical `checkpoint_ns`, `checkpoint_map` lineage, and optional lent **Checkpointing and Persistence** and **Streaming** handles.
The child runs isolated **Channels** and super-step barriers while forwarding `StreamChunk` tuples downward via `DuplexStream` and propagating `GraphInterrupt` or `ParentCommand` exceptions upward.

```mermaid
flowchart LR
    PT["Parent Task (node:task_id)"] -->|"configurable (checkpoint_ns)"| CL["Child PregelLoop"]
    SV["Parent BaseCheckpointSaver"] -->|"CONFIG_KEY_CHECKPOINTER"| CL
    CL -->|"put / get_tuple"| CP["Namespaced Checkpoints"]
    CL -->|"DuplexStream"| SQ["Root Stream Queue"]
    CL -->|"GraphInterrupt (is_nested)"| RL["Root Loop Suppression"]
    CL -->|"ParentCommand"| RW["run_with_retry Rewriter"]
    RW -->|"task.writers"| PT
```

## Core Mechanism

Mounted subgraphs bind a `PregelProtocol` directly to `PregelNode.bound`, whereas imperative subgraphs execute inside node functions; unless `checkpointer=False`, `PregelNode.__init__` discovers mounted graphs and nonlocal or global imperative references at compile time via `find_subgraph_pregel`. At runtime, `_algo.py::prepare_single_task` formats hierarchical `checkpoint_ns` paths (`name:task_id` joined by `NS_SEP = "|"`), appending `|1`, `|2` via `PregelScratchpad.subgraph_counter()` on repeat calls while `recast_checkpoint_ns` strips `:task_id` and numeric segments.

`Pregel._resolve_checkpointer` and `_own_checkpoint_config` resolve child persistence from the child's `checkpointer` setting (`None`, `True`, `False`, or a `BaseCheckpointSaver`). Under `stream(..., subgraphs=True)`, `DuplexStream` forwards child chunks tagged with `loop.checkpoint_ns` into `CONFIG_KEY_STREAM`, while nested `GraphBubbleUp` exceptions unwind `GraphInterrupt` to the root loop or route `Command(graph=Command.PARENT)` (**Send and Command**) via `ParentCommand`.

```python
# libs/langgraph/langgraph/pregel/main.py
def _resolve_checkpointer(self, config: RunnableConfig) -> BaseCheckpointSaver | None:
    if self.checkpointer is False:  # (1)!
        return None
    conf = config.get(CONF, {})
    if CONFIG_KEY_CHECKPOINTER in conf:  # (2)!
        checkpointer = conf[CONFIG_KEY_CHECKPOINTER]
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
    return patch_configurable(  # (3)!
        config,
        {CONFIG_KEY_CHECKPOINT_NS: NS_SEP.join(part.split(NS_END)[0] for part in ns.split(NS_SEP))},
    )
```

1. `checkpointer=False` disables persistence for the child graph even when a parent saver is lent, and excludes the child from `find_subgraph_pregel` discovery.
2. `_algo.py::prepare_single_task` lends the parent's active saver via `CONFIG_KEY_CHECKPOINTER`, overriding any standalone child saver unless explicit checkpoint coordinates reset `configurable` in `ensure_config`.
3. With `checkpointer=True`, `_own_checkpoint_config` strips `:task_id` suffixes while preserving numeric `subgraph_counter` segments, maintaining continuous per-thread state across separate parent invocations.

| Mechanism / Mode | Backing Symbol | Runtime Semantics |
| :--- | :--- | :--- |
| `checkpointer=None` (default) | `Pregel._resolve_checkpointer` | Borrows lent `CONFIG_KEY_CHECKPOINTER` under `node:task_id`, scoping checkpoints to one parent task execution. |
| `checkpointer=True` | `Pregel._own_checkpoint_config` | Borrows parent saver under task-stripped `checkpoint_ns`, retaining state across turns on the same `thread_id`. |
| `checkpointer=False` | `find_subgraph_pregel` | Runs statelessly (`None`) and omits the child from `get_subgraphs()` and recursive `StateSnapshot` inspection. |
| Subgraph discovery | `pregel/_utils.py::find_subgraph_pregel` | Walks `PregelNode.bound` runnable steps, closures, and bytecode globals to populate `PregelNode.subgraphs`. |
| Repeat-call numbering | `PregelScratchpad.subgraph_counter` | Appends `\|1`, `\|2` to `checkpoint_ns` when one parent task invokes subgraphs multiple times. |
| Time-travel cursor | `_internal/_replay.py::ReplayState` | Loads a subgraph's pre-replay checkpoint via `before` on first visit, then resumes latest `get_tuple` lookup in loops. |
| Nested interrupt bubble-up | `PregelLoop._suppress_interrupt` | Skips suppression when `is_nested` (`CONFIG_KEY_TASK_ID` present), unwinding `GraphInterrupt` to the root loop. |
| Parent command escape | `pregel/_retry.py::run_with_retry` | Rewrites `Command.PARENT` via `_checkpoint_ns_for_parent_command` and applies updates through parent `task.writers`. |
| Child stream multiplexing | `pregel/_loop.py::DuplexStream` | Tees child `StreamChunk` events into the parent `CONFIG_KEY_STREAM` sink when `subgraphs=True`. |

## Under the Hood

??? info "Under the hood: ParentCommand namespace rewriting in run_with_retry"
    When a child node returns `Command(graph=Command.PARENT, ...)`, `libs/langgraph/langgraph/graph/state.py::_get_updates` skips local state extraction and `_control_branch` raises `ParentCommand(command)`.
    Both `run_with_retry` and `arun_with_retry` in `libs/langgraph/langgraph/pregel/_retry.py` intercept `ParentCommand`, rewrite `Command.PARENT` to the enclosing graph's namespace via `_checkpoint_ns_for_parent_command` (dropping trailing numeric `subgraph_counter` segments and the child `node:task_id` frame), and re-raise until the target parent task catches it.

    ```python
    # libs/langgraph/langgraph/pregel/_retry.py
    except ParentCommand as exc:
        ns: str = config[CONF][CONFIG_KEY_CHECKPOINT_NS]
        cmd = exc.args[0]
        if cmd.graph in (ns, recast_checkpoint_ns(ns), task.name):  # (1)!
            for w in task.writers:
                w.invoke(cmd, config)
            break
        elif cmd.graph == Command.PARENT:  # (2)!
            exc.args = (replace(cmd, graph=_checkpoint_ns_for_parent_command(ns)),)
        raise
    ```

    1. At the matching parent task frame, `cmd` executes directly against `task.writers` to emit parent state updates and routing writes before terminating the task cleanly.
    2. In the originating child task, `Command.PARENT` is resolved to the concrete parent `checkpoint_ns` string before bubbling out of the child loop.

??? info "Under the hood: Nested GraphInterrupt propagation and CONFIG_KEY_RESUMING"
    `libs/langgraph/langgraph/pregel/_loop.py::PregelLoop.__init__` sets `self.is_nested = CONFIG_KEY_TASK_ID in self.config.get(CONF, {})`, causing `_suppress_interrupt` to suppress `GraphInterrupt` only at the root loop (`not self.is_nested`).
    As `GraphInterrupt` unwinds from a child loop, `PregelLoop._suppress_interrupt` flushes any `durability="exit"` child checkpoint and pending writes, while `PregelRunner.commit` records `(INTERRUPT, exception.args[0])` writes at each enclosing task boundary.
    When execution continues via **Interrupts, Replay, and Resume** or retries a failed parent task under **Retries, Caching, and Timeouts**, `CONFIG_KEY_RESUMING: True` is patched into `configurable` so nested subgraphs resume from saved checkpoints rather than re-applying fresh input.

??? info "Under the hood: Lineage maps, get_state(subgraphs=True), and ReplayState"
    `libs/langgraph/langgraph/pregel/_algo.py::prepare_single_task` records `{parent_ns: checkpoint["id"]}` in `CONFIG_KEY_CHECKPOINT_MAP` (saved under `CheckpointMetadata["parents"]`), while `main.py::_prepare_state_snapshot` reconstructs `task_ns` to populate `PregelTask.state` recursively when `get_state(config, subgraphs=True)` runs.
    When a root graph time-travels, `PregelLoop._first` attaches a shared `libs/langgraph/langgraph/_internal/_replay.py::ReplayState` under `CONFIG_KEY_REPLAY_STATE`; any child loop without a `checkpoint_id` pinned from `checkpoint_map` queries `ReplayState` on entry and pops `CONFIG_KEY_RESUMING`.

    ```python
    # libs/langgraph/langgraph/_internal/_replay.py
    def get_checkpoint(
        self, checkpoint_ns: str, checkpointer: BaseCheckpointSaver, checkpoint_config: RunnableConfig
    ) -> CheckpointTuple | None:
        if self._is_first_visit(checkpoint_ns):  # (1)!
            for saved in checkpointer.list(
                checkpoint_config,
                before={"configurable": {"checkpoint_id": self.checkpoint_id}},
                limit=1,
            ):
                return saved
            return None
        return checkpointer.get_tuple(checkpoint_config)  # (2)!
    ```

    1. `_is_first_visit` strips the `:task_id` suffix into `stable_ns` and queries the latest child checkpoint recorded strictly before the parent replay bound.
    2. Subsequent loop iterations within the same parent replay find `stable_ns` already in `_visited_ns` and load newly created child checkpoints via `get_tuple`.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Subgraphs — Internals](internals.md) for the symbol-to-file source map, `ReplayState` and namespace-parsing data structures, and the step-by-step parent-to-child execution trace.
