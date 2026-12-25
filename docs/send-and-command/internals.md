# Send and Command — Internals

[← Send and Command](index.md)

Dynamic `(PUSH, idx)` task fan-out (`Send`) and combined state-and-control routing (`Command`) span `libs/langgraph/langgraph/types.py`, `libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/graph/_branch.py`, `libs/langgraph/langgraph/pregel/_write.py`, `libs/langgraph/langgraph/pregel/_io.py`, and `libs/langgraph/langgraph/pregel/_algo.py`. These modules lower node outputs, conditional branch packets, and top-level `Command` inputs onto the reserved `TASKS` (`__pregel_tasks`) topic channel and synthetic `branch:to:<node>` trigger channels.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `Send` | `libs/langgraph/langgraph/types.py` | Slotted packet storing target `node`, per-task `arg` payload, and coerced `TimeoutPolicy`. |
| `Command` | `libs/langgraph/langgraph/types.py` | Frozen dataclass carrying `graph`, `update`, `resume`, and `goto` directives plus `_update_as_tuples()` normalization. |
| `CompiledStateGraph.attach_node` | `libs/langgraph/langgraph/graph/state.py` | Attaches dual `ChannelWriteTupleEntry` mappers (`_get_updates` / `_get_root` and `_control_branch`) to every compiled node. |
| `_control_branch` / `_control_static` | `libs/langgraph/langgraph/graph/state.py` | Converts returned `Send` or `Command.goto` targets into `(TASKS, Send)` and `("branch:to:<node>", None)` writes, plus static edge metadata. |
| `CompiledStateGraph.attach_branch` | `libs/langgraph/langgraph/graph/state.py` | Wires conditional `BranchSpec` writers whose `get_writes` callback emits `branch:to:<node>` entries or raw `Send` packets. |
| `BranchSpec._finish` | `libs/langgraph/langgraph/graph/_branch.py` | Validates branch destinations against `START` and `Send(END, ...)` before invoking `ChannelWrite.do_write`. |
| `ChannelWrite.do_write` / `_assemble_writes` | `libs/langgraph/langgraph/pregel/_write.py` | Rejects direct `ChannelWriteEntry(TASKS, ...)` writes while translating raw `Send` entries into `(TASKS, Send)` tuples. |
| `map_command` | `libs/langgraph/langgraph/pregel/_io.py` | Expands top-level `Command` inputs into `(NULL_TASK_ID, channel, value)` writes for `TASKS`, `branch:to:<node>`, `RESUME`, and state channels. |
| `prepare_next_tasks` / `prepare_push_task_send` | `libs/langgraph/langgraph/pregel/_algo.py` | Reads `channels[TASKS]` during the Plan phase to build `(PUSH, idx)` `PregelExecutableTask` instances bound to `packet.arg`. |
| `sanitize_untracked_values_in_send` | `libs/langgraph/langgraph/pregel/_algo.py` | Strips top-level keys backed by `UntrackedValue` channels from dict `Send.arg` payloads prior to checkpointer persistence. |

## Data Structures, Types, and Invariants

`Send` and `Command` are value containers in `libs/langgraph/langgraph/types.py` with no scheduler references. At compile time, `CompiledStateGraph.attach_node` pairs state extraction and control routing inside one `ChannelWrite`, while `prepare_push_task_send` later materializes queued `Send` packets as `(PUSH, idx)` tasks.

```python
# libs/langgraph/langgraph/types.py
class Send:
    __slots__ = ("node", "arg", "timeout")

    def __init__(
        self, /, node: str, arg: Any, *, timeout: float | timedelta | TimeoutPolicy | None = None
    ) -> None:
        self.node = node
        self.arg = arg  # (1)!
        self.timeout = TimeoutPolicy.coerce(timeout)  # (2)!

_DC_KWARGS = {"kw_only": True, "slots": True, "frozen": True}

@dataclass(**_DC_KWARGS)
class Command(Generic[N], ToolOutputMixin):
    graph: str | None = None
    update: Any | None = None
    resume: dict[str, Any] | Any | None = None
    goto: Send | Sequence[Send | N] | N = ()  # (3)!

    def _update_as_tuples(self) -> Sequence[tuple[str, Any]]:  # (4)!
        if isinstance(self.update, dict):
            return list(self.update.items())
        # ... tuple-sequence, annotated schema, and (ROOT, self.update) branches
```

1. `arg` stores an arbitrary per-task payload passed verbatim as task input, bypassing subscribed channel reads.
2. `TimeoutPolicy.coerce` normalizes numeric seconds, `timedelta`, or `TimeoutPolicy` instances at packet construction.
3. `goto` accepts a node name, a `Send`, or a mixed sequence of names and `Send` packets, defaulting to `()`.
4. `_update_as_tuples()` normalizes dicts, `(key, value)` sequences, annotated models or dataclasses, and `ROOT` (`"__root__"`) values.

```python
# libs/langgraph/langgraph/graph/state.py
write_entries: tuple[ChannelWriteEntry | ChannelWriteTupleEntry, ...] = (
    ChannelWriteTupleEntry(mapper=_get_root if output_keys == [ROOT] else _get_updates),  # (1)!
    ChannelWriteTupleEntry(
        mapper=_control_branch,  # (2)!
        static=_control_static(node.ends) if node is not None and node.ends is not None else None,
    ),
)

def _control_branch(value: Any) -> Sequence[tuple[str, Any]]:
    if isinstance(value, Send):
        return ((TASKS, value),)
    # ... collects Command objects into commands; initializes rtn: list[tuple[str, Any]] = []
    for command in commands:
        if command.graph == Command.PARENT:
            raise ParentCommand(command)  # (3)!
        goto_targets = [command.goto] if isinstance(command.goto, (Send, str)) else command.goto
        for go in goto_targets:
            if isinstance(go, Send):
                rtn.append((TASKS, go))  # (4)!
            elif isinstance(go, str) and go != END:
                rtn.append((_CHANNEL_BRANCH_TO.format(go), None))
    return rtn
```

1. `_get_updates` (or `_get_root`) extracts `(key, value)` state writes filtered against `output_key_set`.
2. The second `ChannelWriteTupleEntry` runs `_control_branch` over the same return value and attaches `_control_static(node.ends)` metadata.
3. `Command(graph=Command.PARENT)` raises `ParentCommand` (`GraphBubbleUp` subclass) for parent runner interception (**Subgraphs**).
4. `_control_branch` lowers `Send` targets to `(TASKS, go)` and non-`END` node names to `("branch:to:<node>", None)`.

```python
# libs/langgraph/langgraph/pregel/_algo.py (inside prepare_push_task_send)
idx = cast(int, task_path[1])
sends: Sequence[Send] = channels[TASKS].get()  # after is_available() guard
packet = sends[idx]  # after bounds, isinstance(packet, Send), and processes membership checks
proc = processes[packet.node]
proc_node = proc.node  # returns None if proc_node is None
triggers = PUSH_TRIGGER
checkpoint_ns = f"{parent_ns}{NS_SEP}{packet.node}" if parent_ns else packet.node
task_id = task_id_func(
    checkpoint_id_bytes, checkpoint_ns, str(step), packet.node, PUSH, str(idx)  # (1)!
)
translated_task_path = (*task_path[:3], False)  # (2)!
# ... builds metadata, cache_key, scratchpad, runtime, and patched RunnableConfig
return PregelExecutableTask(
    packet.node,
    packet.arg,  # (3)!
    proc_node,
    writes,
    # ... patched config (CONFIG_KEY_READ_STATE = partial(_proc_input, ...)), triggers, policies, task_id, path
    writers=proc.flat_writers,
    subgraphs=proc.subgraphs,
    timeout=packet.timeout if packet.timeout is not None else proc.timeout,  # (4)!
)
```

1. `_xxhash_str` hashes `PUSH` and `str(idx)` into `task_id`, isolating parallel packets targeting the same node.
2. Appending `False` to `(PUSH, idx, False)` distinguishes step-scheduled `Send` tasks from in-step `Call` futures so interrupts surface directly.
3. `packet.arg` becomes `PregelExecutableTask.input` without invoking `proc.mapper`.
4. Packet-level `timeout` overrides the target node's default `proc.timeout` when present.

Five invariants govern `PUSH` task scheduling and `Command` routing:

- **Reserved `TASKS` Topic Isolation**: `Pregel.__init__` (`libs/langgraph/langgraph/pregel/main.py`) binds `TASKS` (`"__pregel_tasks"`) to `Topic(Send, accumulate=False)`, and `ChannelWrite.do_write` raises `InvalidUpdateError` on explicit `ChannelWriteEntry(TASKS, ...)` writes. Only raw `Send` entries in `_assemble_writes`, `_control_branch` tuples, or `map_command` yields populate `TASKS`.
- **Branch vs. Command Destination Guards**: Both `attach_branch` (`get_writes`) and `_control_branch` omit `branch:to:*` writes for string `END` targets so that path terminates at the barrier. On invalid destinations, `BranchSpec._finish` (`libs/langgraph/langgraph/graph/_branch.py`) eagerly raises `ValueError` on `None` or `START` and `InvalidUpdateError` on `Send(END, ...)`, whereas `_control_branch` enqueues `Send` packets unconditionally and `prepare_push_task_send` later skips unknown `packet.node` names (including `END`) with a warning.
- **Decoupled Input and `CONFIG_KEY_READ_STATE`**: Unlike `(PULL, name)` tasks hydrated via `_proc_input` (**The Super-Step Loop**, **State Schemas and Reducers**), `(PUSH, idx)` tasks receive `packet.arg` directly. `prepare_push_task_send` binds `CONFIG_KEY_READ_STATE` (`"__pregel_read_state"`) to `partial(_proc_input, proc, ...)`—set to `None` on PULL tasks—so state-injected tools can read node state without leaking into nested graphs.
- **Deterministic Fold Order**: During `apply_writes`, `task_path_str` zero-pads `idx` (`f"{tup:010d}"`) so parallel `(PUSH, idx)` writes fold into reducer channels (**Channels**) in exact `TASKS` insertion order.
- **Cross-Subsystem Boundaries**: `Command(resume=...)` drives interrupt continuation (**Interrupts, Replay, and Resume**), `Command.PARENT` escapes child graphs (**Subgraphs**), and in-step `@task` calls use 5-element `(PUSH, task.path, idx, task.id, Call)` paths in `prepare_push_task_functional` (**Functional API**).

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant N as "Node / BranchSpec"
    participant W as "ChannelWrite (_write.py)"
    participant L as "Pregel / PregelLoop"
    participant T as "Topic[Send] (TASKS)"
    participant A as "_algo.py"
    participant R as "PregelRunner (_runner.py)"

    N->>W: "Command / Send -> do_write()"
    W->>W: "_assemble_writes() -> (TASKS, Send)"
    L->>A: "after_tick() -> apply_writes()"
    A->>T: "update([Send, ...])"
    L->>A: "tick() -> prepare_next_tasks()"
    A->>T: "get() -> enumerate (PUSH, idx)"
    A->>A: "prepare_push_task_send()"
    L->>R: "runner.tick(tasks) with packet.arg"
```

1. **`CompiledStateGraph.attach_node` and `_control_branch`** (`libs/langgraph/langgraph/graph/state.py`): After `proc.bound` returns, `ChannelWrite` executes `_get_updates` and `_control_branch` to buffer state tuples, `("branch:to:<node>", None)` triggers, and `(TASKS, Send)` packets in `task.writes` (**Graph to Pregel Compilation**).
2. **`CompiledStateGraph.attach_branch` and `BranchSpec._finish`** (`libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/graph/_branch.py`): Attached `BranchSpec` writers read uncommitted task writes via `ChannelRead.do_read(..., fresh=True)` and map branch keys through `self.ends` while passing `Send` objects unchanged to `ChannelWrite.do_write` and `_assemble_writes`.
3. **`PregelLoop.after_tick` and `apply_writes`** (`libs/langgraph/langgraph/pregel/_loop.py`, `libs/langgraph/langgraph/pregel/_algo.py`): `apply_writes` sorts tasks by `writes_sort_key(task_path_str(t.path))` and calls `channels[TASKS].update(vals)`, replacing prior-step packets (`accumulate=False`) and advancing `channel_versions[TASKS]`.
4. **`prepare_next_tasks`** (`libs/langgraph/langgraph/pregel/_algo.py`): Entering the next super-step, `prepare_next_tasks` reads `channels.get(TASKS)` before scanning `trigger_to_nodes` for `(PULL, name)` candidates, invoking `prepare_single_task((PUSH, idx), ...)` per packet.
5. **`prepare_push_task_send`** (`libs/langgraph/langgraph/pregel/_algo.py`): Resolves `processes[packet.node]`, hashes the `(PUSH, idx)` `task_id`, and constructs a `PregelExecutableTask` with `input=packet.arg`, `triggers=(PUSH,)`, and `writers=proc.flat_writers`.
6. **`PregelRunner.tick` and `apply_writes`** (`libs/langgraph/langgraph/pregel/_runner.py`, `libs/langgraph/langgraph/pregel/_algo.py`): `PregelRunner` runs all `(PUSH, idx)` and `(PULL, name)` tasks concurrently with isolated `writes` deques, and the next `apply_writes` barrier clears `TASKS` via `update(())` unless workers emitted chained `Send` packets.

??? info "Under the hood: Top-level Command input via map_command and NULL_TASK_ID"
    When `PregelLoop._first` (`libs/langgraph/langgraph/pregel/_loop.py`) receives a `Command` as top-level graph input on an existing checkpoint (`is_resuming=True`), it bypasses `map_input` on `START` and groups tuples from `pregel/_io.py::map_command` under `NULL_TASK_ID` (`"00000000-0000-0000-0000-000000000000"`). `_first` applies those writes immediately via `apply_writes` inside `PregelTaskWrites((), INPUT, null_writes, [])`; because `triggers` is empty, `apply_writes` sets `bump_step = False`, updating targeted channels without clearing untouched `EphemeralValue` channels before the first `tick()`.

    ```python
    # libs/langgraph/langgraph/pregel/_io.py
    def map_command(cmd: Command) -> Iterator[tuple[str, str, Any]]:
        if cmd.graph == Command.PARENT:
            raise InvalidUpdateError("There is no parent graph")
        if cmd.goto:
            sends = cmd.goto if isinstance(cmd.goto, (tuple, list)) else [cmd.goto]
            for send in sends:
                if isinstance(send, Send):
                    yield (NULL_TASK_ID, TASKS, send)  # (1)!
                elif isinstance(send, str):
                    yield (NULL_TASK_ID, f"branch:to:{send}", START)  # (2)!
                # ... else raises TypeError; cmd.resume yields (NULL_TASK_ID, RESUME, cmd.resume)
        if cmd.update:
            for k, v in cmd._update_as_tuples():
                yield (NULL_TASK_ID, k, v)
    ```

    1. Top-level `Send` targets enqueue directly into `TASKS` under `NULL_TASK_ID` for next-tick `(PUSH, idx)` preparation.
    2. String targets write `START` into `branch:to:<send>`, triggering the named node as a `(PULL, name)` task without executing the hidden `START` node.

??? info "Under the hood: UntrackedValue sanitization inside persisted Send packets"
    Fan-out branches frequently construct `Send("worker", {**state, "item": x})`, embedding full graph state inside `packet.arg`. When `PregelLoop._has_untracked_channels` is true, `PregelLoop.put_writes` (`libs/langgraph/langgraph/pregel/_loop.py`) retains the unsanitized `Send` in memory in `checkpoint_pending_writes` for live execution while filtering `writes_to_save` (and `_put_checkpoint` sanitizes `checkpoint["channel_values"][TASKS]`) through `pregel/_algo.py::sanitize_untracked_values_in_send` so `UntrackedValue` payloads never reach `BaseCheckpointSaver` (**Checkpointing and Persistence**).

    ```python
    # libs/langgraph/langgraph/pregel/_algo.py
    def sanitize_untracked_values_in_send(
        packet: Send, channels: Mapping[str, BaseChannel]
    ) -> Send:
        if not isinstance(packet.arg, dict):
            return packet
        sanitized_arg = {
            k: v
            for k, v in packet.arg.items()
            if not isinstance(channels.get(k), UntrackedValue)  # (1)!
        }
        return Send(node=packet.node, arg=sanitized_arg, timeout=packet.timeout)
    ```

    1. Only top-level dict keys matching registered `UntrackedValue` channel names are stripped; nested dicts and custom object payloads pass through unchanged.

??? info "Under the hood: Static destination inference and simultaneous PULL + PUSH scheduling"
    Because `Command.goto` executes inside node code rather than a `BranchSpec`, `StateGraph.add_node` (`libs/langgraph/langgraph/graph/state.py`) inspects return annotations (including `Union` types containing `Command[Literal["a", "b"]]`) or explicit `destinations` arguments to populate `StateNodeSpec.ends`. `StateGraph.validate` verifies those targets against registered nodes, and `ChannelWrite.get_static_writes` (`libs/langgraph/langgraph/pregel/_write.py`) reads `_control_static(node.ends)` for graph rendering without constraining runtime `Send` targets. At runtime, `prepare_next_tasks` takes the union of `TASKS` packets and `trigger_to_nodes` candidates, so writing `Send("X", custom_arg)` and `branch:to:X` in the same step schedules both `(PUSH, idx)` and `(PULL, "X")` tasks concurrently under distinct `_xxhash_str` task IDs.
