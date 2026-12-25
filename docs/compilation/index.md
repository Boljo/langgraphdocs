# Graph to Pregel Compilation

`StateGraph.compile()` lowers a declarative node-and-edge builder into a `CompiledStateGraph(Pregel)` actor network without introducing a separate graph-traversal scheduler (`libs/langgraph/langgraph/graph/state.py`). Every node, directed edge, multi-source join, and conditional branch compiles into `PregelNode` reader-writer chains wired through synthetic control channels (`branch:to:*` and `join:*`). At runtime, **The Super-Step Loop** advances control flow strictly by version-comparing those channels across super-step barriers.

## Conceptual Model

Compilation separates data flow from control flow: nodes read and update shared state channels derived from **State Schemas and Reducers**, while dedicated synthetic **Channels** carry activation triggers between nodes. Attaching an edge or conditional branch appends a writer onto the upstream `PregelNode` that publishes into the downstream target's trigger channel.

```mermaid
flowchart LR
    IN["START (EphemeralValue)"] --> SN["Hidden START PregelNode"]
    SN -->|"disperses fields"| SC["Shared State Channels"]
    SN -->|"attach_edge()"| BTA["branch:to:a (EphemeralValue)"]
    BTA -->|"triggers"| NA["PregelNode: a"]
    SC -->|"reads input_schema"| NA
    NA -->|"ChannelWrite updates"| SC
    NA -->|"attach_edge([a, b], c)"| JN["join:a+b:c (NamedBarrierValue)"]
    NA -->|"attach_branch() [fresh=True]"| BTD["branch:to:d (LastValueAfterFinish)"]
    JN -->|"all arrivals"| NC["PregelNode: c"]
    BTD -->|"after finish()"| ND["Deferred PregelNode: d"]
```

## Core Mechanism

Before lowering, `StateGraph.validate()` verifies that `START` has at least one outgoing path, every edge or branch endpoint resolves to a registered `StateNodeSpec` (allowing `START` as source and `END` as target), and static interrupt names exist in `self.nodes`. `StateGraph.compile()` then derives `output_channels` and `stream_channels`—filtering out `ManagedValue` specs from **State Schemas and Reducers**—and instantiates `CompiledStateGraph` with `auto_validate=False`.

Topology lowering proceeds in three attachment passes over the unvalidated `CompiledStateGraph` instance before `compiled.validate()` verifies channel subscriptions and indexes triggers.

```python
# libs/langgraph/langgraph/graph/state.py (StateGraph.compile)
compiled = CompiledStateGraph(
    builder=self,
    schema_to_mapper={},
    nodes={},
    channels={  # (1)!
        **self.channels,
        **self.managed,
        START: EphemeralValue(self.input_schema),
    },
    input_channels=START,
    auto_validate=False,
    # ...
)
compiled.attach_node(START, None)  # (2)!
for key, node in self.nodes.items():
    compiled.attach_node(key, node)
for start, end in self.edges:
    compiled.attach_edge(start, end)  # (3)!
for starts, end in self.waiting_edges:
    compiled.attach_edge(starts, end)
for start, branches in self.branches.items():
    for name, branch in branches.items():
        compiled.attach_branch(start, name, branch)  # (4)!
return compiled.validate()  # (5)!
```

1. Merges schema-derived state channels and `ManagedValue` specs with `START: EphemeralValue(self.input_schema)` as the single graph entry channel.
2. Registers the hidden `START` `PregelNode` to disperse input keys into state channels, then lowers each `StateNodeSpec` alongside its `branch:to:<key>` trigger channel.
3. Lowers single-source `(start, end)` edges into `branch:to:<end>` writes and multi-source `(starts, end)` waiting edges into `join:<starts>:<end>` barrier channels.
4. Appends each `BranchSpec` routing callable onto the source node's `writers` list with a `fresh=True` state reader.
5. Runs `Pregel.validate()` (`libs/langgraph/langgraph/pregel/main.py`) to execute `validate_graph()` and build the `trigger_to_nodes` dispatch map.

| Graph Declaration | Lowering Method | Synthetic Channel & Type | Lowered `PregelNode` Wiring |
| :--- | :--- | :--- | :--- |
| `START` entrypoint | `attach_node(START, None)` | `START`: `EphemeralValue(input_schema)` | Hidden `PregelNode` (`triggers=[START]`) dispersing input fields via `_get_updates` or `_get_root`. |
| Standard node (`defer=False`) | `attach_node(key, spec)` | `branch:to:<key>`: `EphemeralValue(Any, guard=False)` | `PregelNode` (`triggers=["branch:to:<key>"]`) reading `input_schema` keys via `_pick_mapper` and writing state tuples. |
| Deferred node (`defer=True`) | `attach_node(key, spec)` | `branch:to:<key>`: `LastValueAfterFinish(Any)` | Holds trigger availability until `apply_writes` calls `finish()` when `updated_channels.isdisjoint(trigger_to_nodes)`. |
| Single edge `(u, v)` | `attach_edge(u, v)` | Reuses `branch:to:<v>` | Appends `ChannelWrite((ChannelWriteEntry("branch:to:<v>", None),))` to `nodes[u].writers`; edges to `END` emit no write. |
| Waiting edge `([u1, u2], v)` | `attach_edge(starts, v)` | `join:u1+u2:v`: `NamedBarrierValue(str, set(starts))` | Each predecessor writes its own name to `join:...`, added to `nodes[v].triggers` (`NamedBarrierValueAfterFinish` if `defer=True`). |
| Conditional edge | `attach_branch(u, name, spec)` | Targets existing `branch:to:<dest>` | Appends `BranchSpec.run(get_writes, reader)` to `nodes[u].writers` reading uncommitted state via `ChannelRead.do_read(..., fresh=True)`. |

## Under the Hood

??? info "Under the hood: Unguarded node triggers and defer=True barrier gating"
    `CompiledStateGraph.attach_node` (`libs/langgraph/langgraph/graph/state.py::CompiledStateGraph.attach_node`) allocates `branch:to:<key>` as `EphemeralValue(Any, guard=False)` for standard nodes. Disabling the single-write guard allows multiple upstream nodes finishing in the same super-step to write `None` into `branch:to:<key>` without raising `InvalidUpdateError`, scheduling `<key>` once in the next step. When `StateNodeSpec.defer` is `True` (`libs/langgraph/langgraph/graph/_node.py::StateNodeSpec`), `attach_node` substitutes `LastValueAfterFinish(Any)` and `attach_edge` upgrades incoming `join:*` barriers to `NamedBarrierValueAfterFinish`, withholding availability until `finish()` fires at tentative run end.

    ```python
    # libs/langgraph/langgraph/graph/state.py (attach_node & attach_edge)
    branch_channel = _CHANNEL_BRANCH_TO.format(key)
    self.channels[branch_channel] = (
        LastValueAfterFinish(Any) if node.defer else EphemeralValue(Any, guard=False)  # (1)!
    )
    # Multi-source waiting edge in attach_edge(starts, end):
    channel_name = f"join:{'+'.join(starts)}:{end}"
    if self.builder.nodes[end].defer:
        self.channels[channel_name] = NamedBarrierValueAfterFinish(str, set(starts))  # (2)!
    else:
        self.channels[channel_name] = NamedBarrierValue(str, set(starts))
    self.nodes[end].triggers.append(channel_name)
    ```

    1. `guard=False` permits multiple predecessors to trigger `key` in one super-step, whereas `LastValueAfterFinish` blocks until `finish()`.
    2. `NamedBarrierValue` waits for every node name in `set(starts)` before becoming available and resets upon `consume()`.

??? info "Under the hood: Fresh intra-task reads in conditional branches"
    A node's state `ChannelWrite` executes before its outgoing branch writers, but those updates stay buffered inside the task's local `writes` deque until the super-step barrier. To prevent conditional routing from evaluating against stale pre-node state, `CompiledStateGraph.attach_branch` binds `partial(ChannelRead.do_read, ..., fresh=True)` (`libs/langgraph/langgraph/pregel/_read.py::ChannelRead.do_read`), which calls `libs/langgraph/langgraph/pregel/_algo.py::local_read` with `fresh=True` to overlay the task's uncommitted writes onto copied channels. Inside `BranchSpec._route` (`libs/langgraph/langgraph/graph/_branch.py::BranchSpec._route`), dict outputs without an explicit `branch.input_schema` are also merged via `{**input, **value}` so transient non-channel keys returned by the node remain visible to the routing callable.

    ```python
    # libs/langgraph/langgraph/graph/state.py & _branch.py
    reader = partial(
        ChannelRead.do_read,
        select=channels[0] if channels == [ROOT] else channels,
        fresh=True,  # (1)!
        mapper=mapper,
    )
    self.nodes[start].writers.append(branch.run(get_writes, reader))

    # Inside BranchSpec._route(input, config, *, reader, writer):
    value = reader(config)
    if isinstance(value, dict) and isinstance(input, dict) and self.input_schema is None:
        value = {**input, **value}  # (2)!
    ```

    1. Overlays uncommitted task-local writes via `local_read(..., fresh=True)` before invoking the routing callable.
    2. For dict states without an explicit `branch.input_schema`, preserves extra transient keys returned by the upstream node.

??? info "Under the hood: Writer coalescing and trigger_to_nodes indexing"
    `attach_node` seeds every `PregelNode.writers` list with a `ChannelWrite` of `ChannelWriteTupleEntry` mappers (`_get_updates` or `_get_root` for state updates plus `_control_branch` for dynamic control tuples covered in **Send and Command**), while each `attach_edge` call appends another `ChannelWrite` instance. When `PregelNode.node` constructs the executable `RunnableSeq`, `PregelNode.flat_writers` (`pregel/_read.py::PregelNode.flat_writers`) coalesces trailing consecutive `ChannelWrite` instances into a single batch while preserving `BranchSpec` callables registered via `ChannelWrite.register_writer` (`libs/langgraph/langgraph/pregel/_write.py::ChannelWrite.register_writer`). Finally, `Pregel.validate()` runs `validate_graph()` (`libs/langgraph/langgraph/pregel/_validate.py::validate_graph`) to reject reserved names or unsubscribed `START` inputs before `_trigger_to_nodes()` inverts `node.triggers` into the runtime `trigger_to_nodes` index.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Graph to Pregel Compilation — Internals](internals.md) for the symbol-to-file source map across `graph/state.py`, `graph/_node.py`, `graph/_branch.py`, and `pregel/_validate.py`, internal `StateNodeSpec` and `BranchSpec` invariants, and the step-by-step `compile()` execution walkthrough.
