# Graph to Pregel Compilation — Internals

[← Graph to Pregel Compilation](index.md)

Compilation lowers `StateGraph` declarations in `libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/graph/_node.py`, and `libs/langgraph/langgraph/graph/_branch.py` onto `PregelNode`, `ChannelRead`, and `ChannelWrite` primitives across `libs/langgraph/langgraph/pregel/_read.py`, `libs/langgraph/langgraph/pregel/_write.py`, `libs/langgraph/langgraph/pregel/_validate.py`, and `libs/langgraph/langgraph/pregel/main.py`.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `StateNodeSpec` | `libs/langgraph/langgraph/graph/_node.py` | Slotted dataclass holding `runnable`, `input_schema`, `defer`, `ends`, and node policies prior to compilation. |
| `BranchSpec` | `libs/langgraph/langgraph/graph/_branch.py` | `NamedTuple` (`path`, `ends`, `input_schema`) wrapping conditional routing callables via `run`, `_route`, and `_finish`. |
| `StateGraph.validate` | `libs/langgraph/langgraph/graph/state.py` | Verifies at least one outgoing edge or branch from `START`, source and target node existence, and static interrupt node names. |
| `StateGraph.compile` | `libs/langgraph/langgraph/graph/state.py` | Applies `_NodeDefaults`, instantiates `CompiledStateGraph` with `auto_validate=False`, attaches graph elements, and calls `validate()`. |
| `CompiledStateGraph` | `libs/langgraph/langgraph/graph/state.py` | `Pregel` subclass retaining `builder` and `schema_to_mapper` alongside lowered `nodes`, `channels`, and `trigger_to_nodes`. |
| `CompiledStateGraph.attach_node` | `libs/langgraph/langgraph/graph/state.py` | Registers the hidden `START` `PregelNode` or allocates `branch:to:<key>` and binds a `StateNodeSpec` into a `PregelNode`. |
| `CompiledStateGraph.attach_edge` | `libs/langgraph/langgraph/graph/state.py` | Appends `branch:to:<end>` writes for single edges or synthesizes `join:<starts>:<end>` barrier channels for `waiting_edges`. |
| `CompiledStateGraph.attach_branch` | `libs/langgraph/langgraph/graph/state.py` | Attaches a `BranchSpec.run` writer configured with `partial(ChannelRead.do_read, ..., fresh=True)` to the source node. |
| `PregelNode.flat_writers` | `libs/langgraph/langgraph/pregel/_read.py` | Cached property coalescing trailing consecutive `ChannelWrite` instances before `PregelNode.node` constructs `RunnableSeq`. |
| `ChannelWrite` | `libs/langgraph/langgraph/pregel/_write.py` | Runnable writer assembling `ChannelWriteEntry` and `ChannelWriteTupleEntry` items into `CONFIG_KEY_SEND` task writes. |
| `validate_graph` | `libs/langgraph/langgraph/pregel/_validate.py` | Enforces `RESERVED` name exclusions and channel/trigger referential integrity before `Pregel.validate` builds `trigger_to_nodes`. |

## Data Structures, Types, and Invariants

`StateGraph` accumulates builder metadata in `nodes: dict[str, StateNodeSpec]`, `edges: set[tuple[str, str]]`, `waiting_edges: set[tuple[tuple[str, ...], str]]`, and `branches: defaultdict[str, dict[str, BranchSpec]]`. During `compile()`, `CompiledStateGraph` lowers each structure into synthetic trigger channels and `PregelNode.writers` entries.

```python
# libs/langgraph/langgraph/graph/state.py (CompiledStateGraph.attach_node)
write_entries: tuple[ChannelWriteEntry | ChannelWriteTupleEntry, ...] = (
    ChannelWriteTupleEntry(
        mapper=_get_root if output_keys == [ROOT] else _get_updates  # (1)!
    ),
    # ... _control_branch ChannelWriteTupleEntry
)
# ...
branch_channel = _CHANNEL_BRANCH_TO.format(key)
self.channels[branch_channel] = (
    LastValueAfterFinish(Any)
    if node.defer
    else EphemeralValue(Any, guard=False)  # (2)!
)
self.nodes[key] = PregelNode(
    triggers=[branch_channel],
    channels=(ROOT if is_single_input else input_channels),  # (3)!
    mapper=mapper,
    writers=[ChannelWrite(write_entries)],
    # ...
    bound=node.runnable,
)
```

1. `_get_updates` filters dict or schema updates against `output_key_set` (scoped to non-managed `input_schema` keys on `START` and all state/managed keys on declared nodes), while a paired `_control_branch` entry extracts dynamic routing targets (**Send and Command**).
2. `_CHANNEL_BRANCH_TO` (`"branch:to:{}"`) defaults to `EphemeralValue(Any, guard=False)` so concurrent incoming edges do not conflict, switching to `LastValueAfterFinish(Any)` when `node.defer` is `True`.
3. `triggers` contains only synthetic control channels, whereas `channels` lists the state and `ManagedValue` keys read as node input through `mapper` (**State Schemas and Reducers**).

Directed edges and multi-predecessor joins extend the predecessor and successor `PregelNode` configurations in `attach_edge`:

```python
# libs/langgraph/langgraph/graph/state.py (CompiledStateGraph.attach_edge)
def attach_edge(self, starts: str | Sequence[str], end: str) -> None:
    if isinstance(starts, str):
        if end != END:
            self.nodes[starts].writers.append(
                ChannelWrite(
                    (ChannelWriteEntry(_CHANNEL_BRANCH_TO.format(end), None),)  # (1)!
                )
            )
    elif end != END:
        channel_name = f"join:{'+'.join(starts)}:{end}"
        if self.builder.nodes[end].defer:
            self.channels[channel_name] = NamedBarrierValueAfterFinish(
                str, set(starts)  # (2)!
            )
        else:
            self.channels[channel_name] = NamedBarrierValue(str, set(starts))
        self.nodes[end].triggers.append(channel_name)
        for start in starts:
            self.nodes[start].writers.append(
                ChannelWrite((ChannelWriteEntry(channel_name, start),))  # (3)!
            )
```

1. A single edge to a non-`END` target appends a `None` marker write to `"branch:to:<end>"` after the source node's state update writer.
2. Multi-source `waiting_edges` allocate `"join:<+starts>:<end>"` backed by `NamedBarrierValue` (or `NamedBarrierValueAfterFinish` when `end` has `defer=True`) (**Channels**).
3. Every predecessor writes its own node name `start` into the shared `join:*` barrier channel, which becomes available only once the full `set(starts)` arrives.

Conditional edges registered via `add_conditional_edges` compile through `attach_branch` into a fresh-reading writer appended after state updaters:

```python
# libs/langgraph/langgraph/graph/state.py (CompiledStateGraph.attach_branch)
writes = [
    (
        ChannelWriteEntry(
            p if p == END else _CHANNEL_BRANCH_TO.format(p), None  # (1)!
        )
        if not isinstance(p, Send)
        else p
    )
    for p in packets
    if (True if static else p != END)
]
# ...
reader: Callable[[RunnableConfig], Any] | None = partial(
    ChannelRead.do_read,
    select=channels[0] if channels == [ROOT] else channels,
    fresh=True,  # (2)!
    mapper=mapper,
)
# ...
self.nodes[start].writers.append(branch.run(get_writes, reader))  # (3)!
```

1. `get_writes` translates resolved node names into `"branch:to:<dest>"` `ChannelWriteEntry` tuples, eliding `END` during live execution (`static=False`) while preserving `END` for static graph analysis (`static=True`).
2. `fresh=True` instructs `ChannelRead.do_read` (`pregel/_read.py`) to read task-local state overlaid with uncommitted writes from the executing node (**The Super-Step Loop**).
3. `BranchSpec.run` returns a `RunnableCallable` registered via `ChannelWrite.register_writer` and appends it to `self.nodes[start].writers`.

Three invariants govern compiled `StateGraph` topologies:

- **Separated Trigger and Payload Channels**: Declared `PregelNode` instances subscribe only to `branch:to:<key>` and `join:*` channels in `triggers` while reading state payloads from `channels`. Mutating a state channel never schedules a `StateGraph` node unless a control channel in `triggers` advances version.
- **Hidden `START` Dispersion and `END` Elision**: `attach_node(START, None)` creates a `TAG_HIDDEN` `PregelNode` with `triggers=[START]`, `channels=START` (`EphemeralValue(self.input_schema)`), and `DEFAULT_BOUND` to scatter input fields into state channels. `END` allocates neither a `PregelNode` nor a `branch:to:__end__` channel because omitting downstream trigger writes terminates the path.
- **Deferred Graph Validation (`auto_validate=False`)**: `StateGraph.compile()` constructs `CompiledStateGraph` with `nodes={}` and `auto_validate=False` because `PregelNode` subscribers (including the `START` node) plus `branch:to:*` and `join:*` channels are populated incrementally by `attach_node` and `attach_edge`. Calling `compiled.validate()` last runs `validate_graph` across the complete node and channel maps and indexes `trigger_to_nodes`.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant SG as "StateGraph"
    participant CSG as "CompiledStateGraph"
    participant PN as "PregelNode"
    participant CW as "ChannelWrite"
    participant BS as "BranchSpec"
    participant PR as "Pregel"
    participant VG as "_validate.py"

    SG->>SG: "validate()"
    SG->>CSG: "__init__(auto_validate=False)"
    CSG->>PR: "__init__(input_channels=START)"
    SG->>CSG: "attach_node(START, None)"
    SG->>CSG: "attach_node(key, StateNodeSpec)"
    CSG->>CW: "ChannelWrite(write_entries)"
    CSG->>PN: "PregelNode(triggers, channels, writers)"
    SG->>CSG: "attach_edge(starts, end)"
    CSG->>CW: "ChannelWrite(ChannelWriteEntry)"
    SG->>CSG: "attach_branch(start, name, branch)"
    CSG->>BS: "run(get_writes, ChannelRead.do_read)"
    BS->>CW: "register_writer(RunnableCallable)"
    SG->>PR: "compiled.validate()"
    PR->>VG: "validate_graph(nodes, channels, ...)"
    PR->>PR: "_trigger_to_nodes(nodes)"
```

1. **`StateGraph.compile` and `StateGraph.validate`** (`libs/langgraph/langgraph/graph/state.py`): Validates the checkpointer and msgpack schema allowlist (**Checkpointing and Persistence**), then invokes `StateGraph.validate` to confirm `START` presence, edge/branch endpoint membership, and interrupt node names. It computes `output_channels` and `stream_channels` (excluding `ManagedValue` entries) and applies `_NodeDefaults` to each `StateNodeSpec` (**Retries, Caching, and Timeouts**).
2. **`CompiledStateGraph.__init__`** (`libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/pregel/main.py`): Initializes `Pregel` with `auto_validate=False`, `stream_mode="updates"`, `input_channels=START`, and `channels={**self.channels, **self.managed, START: EphemeralValue(self.input_schema)}`. `Pregel.__init__` also registers the reserved `TASKS: Topic(Send, accumulate=False)` channel (**Send and Command**).
3. **`CompiledStateGraph.attach_node`** (`libs/langgraph/langgraph/graph/state.py`): Attaches `(START, None)` first, followed by each `(key, StateNodeSpec)` pair, memoizing per-schema coercion functions in `schema_to_mapper` via `_pick_mapper`. `compile()` then records `_output_mapper` and `_state_mapper` for `output_schema` and `state_schema` coercion (**State Schemas and Reducers**).
4. **`CompiledStateGraph.attach_edge`** (`libs/langgraph/langgraph/graph/state.py`): Iterates `self.edges` to append `branch:to:<end>` `ChannelWrite` entries and iterates `self.waiting_edges` to register `join:<+starts>:<end>` barrier channels and predecessor writers.
5. **`CompiledStateGraph.attach_branch`** (`libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/graph/_branch.py`): Resolves each `BranchSpec.input_schema` (defaulting to the source node's `input_schema`, or `state_schema` for `START`), binds `partial(ChannelRead.do_read, ..., fresh=True)`, and appends `branch.run(get_writes, reader)` to `self.nodes[start].writers`.
6. **`Pregel.validate` and `_trigger_to_nodes`** (`libs/langgraph/langgraph/pregel/main.py`, `libs/langgraph/langgraph/pregel/_validate.py`): Verifies async timeout compatibility, executes `validate_graph` to check `RESERVED` collisions and channel/subscription integrity, and populates `self.trigger_to_nodes` mapping each trigger channel to its subscribed node names.

??? info "Under the hood: Fresh branch reads and transient dict passthrough"
    At task execution time, `PregelNode.node` (`libs/langgraph/langgraph/pregel/_read.py`) chains `RunnableSeq(self.bound, *self.flat_writers)`. The first `ChannelWrite._write` (`pregel/_write.py`) sends filtered state tuples to the task's `writes` deque via `CONFIG_KEY_SEND` and returns `input` (the raw return value of `bound`) unchanged to downstream writers. When `BranchSpec._route` (`libs/langgraph/langgraph/graph/_branch.py`) runs next, `reader(config)` invokes `ChannelRead.do_read(..., fresh=True)`, which calls `libs/langgraph/langgraph/pregel/_algo.py::local_read` to clone channels and apply uncommitted `task.writes` so reducers execute before routing.

    ```python
    # libs/langgraph/langgraph/graph/_branch.py (BranchSpec._route)
    if reader:
        value = reader(config)  # (1)!
        if (
            isinstance(value, dict)
            and isinstance(input, dict)
            and self.input_schema is None
        ):
            value = {**input, **value}  # (2)!
    else:
        value = input
    result = self.path.invoke(value, config)
    return self._finish(writer, input, result, config)  # (3)!
    ```

    1. Reads task-local state with `fresh=True`, reflecting reducer-folded channel updates emitted earlier in the same task.
    2. Overlays `**value` onto `**input` when `self.input_schema is None`, allowing undeclared transient keys in `input` to reach `self.path` while keeping reduced channel values authoritative.
    3. Resolves `result` through `self.ends`, rejects `None` or `START` targets, and invokes `ChannelWrite.do_write(config, entries)` to buffer `branch:to:<dest>` writes.

??? info "Under the hood: Deferred node barrier channels (defer=True)"
    In graphs with asymmetric path lengths, an `EphemeralValue` trigger schedules its target node on every upstream arrival rather than waiting for longer parallel branches to finish. Setting `defer=True` on `add_node` switches `branch:to:<key>` to `LastValueAfterFinish(Any)` in `attach_node` and switches incoming `join:*` waiting edges to `NamedBarrierValueAfterFinish(str, set(starts))` in `attach_edge`. Both channel classes accumulate writes in `update()` while reporting `is_available() == False` until `pregel/_algo.py::apply_writes` observes `updated_channels.isdisjoint(trigger_to_nodes)` and calls `finish()`, releasing the deferred node for execution at tentative super-step quiescence.

??? info "Under the hood: Writer coalescing and static destination metadata"
    `PregelNode.flat_writers` (`libs/langgraph/langgraph/pregel/_read.py`) copies `self.writers` and folds `writers[-2]` and `writers[-1]` right-to-left whenever both elements are `ChannelWrite` instances, combining state updates and unconditional `attach_edge` writes into one `ChannelWrite` invocation. Because `attach_branch` executes after `attach_edge` and appends a `RunnableCallable` rather than a `ChannelWrite`, a trailing conditional branch halts right-to-left folding while preserving sequential execution inside `RunnableSeq`. For static topology rendering (`Pregel.get_graph`), `BranchSpec.run` attaches `_is_channel_writer` metadata via `ChannelWrite.register_writer` using `get_writes(..., static=True)` alongside `ChannelWriteTupleEntry.static` from `_control_static(node.ends)`.
