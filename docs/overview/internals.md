# Architecture Overview — Internals

[← Architecture Overview](../index.md)

Package boundaries, `Pregel` lowering entry points, `Runtime[ContextT]` propagation, and reserved `RunnableConfig` keys span `libs/langgraph/` (v1.3.6: `pregel/main.py`, `pregel/protocol.py`, `graph/state.py`, `func/__init__.py`, `runtime.py`, `_internal/_constants.py`), `libs/checkpoint/` (v4.4.2), and `libs/prebuilt/` (v1.2.0).

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `PregelProtocol`, `StreamProtocol` | `libs/langgraph/langgraph/pregel/protocol.py` | Abstract `Runnable` execution and state-inspection contract (`PregelProtocol`, implemented by `Pregel` and `RemoteGraph`) plus `StreamChunk` sink wrapper (`StreamProtocol`). |
| `Pregel`, `NodeBuilder` | `libs/langgraph/langgraph/pregel/main.py` | Bulk Synchronous Parallel (BSP) engine binding `PregelNode` actors to `BaseChannel` state; fluent builder for direct actor construction. |
| `StateGraph`, `CompiledStateGraph` | `libs/langgraph/langgraph/graph/state.py` | Declarative schema-and-edge builder and its compiled `Pregel` subclass (`input_channels=START`, `stream_mode="updates"`). |
| `entrypoint`, `entrypoint.final`, `task` | `libs/langgraph/langgraph/func/__init__.py` | Functional API decorators lowering an imperative callable into a three-channel (`START`, `END`, `PREVIOUS`) `Pregel` graph and `@task` futures. |
| `Runtime`, `ExecutionInfo`, `RunControl`, `get_runtime` | `libs/langgraph/langgraph/runtime.py` | Immutable run-scoped dependency envelope, per-task execution metadata, lock-free cooperative drain signal, and `ContextVar`-backed accessor. |
| `CONF`, `CONFIG_KEY_*`, `RESERVED` | `libs/langgraph/langgraph/_internal/_constants.py` | Interned string keys partitioning `RunnableConfig["configurable"]` plumbing (`__pregel_*`), checkpoint coordinates, and reserved write channels. |
| `RunnableCallable`, `KWARGS_CONFIG_KEYS` | `libs/langgraph/langgraph/_internal/_runnable.py` | Signature-inspecting `Runnable` adapter injecting `runtime`, `config`, `writer`, `store`, `previous`, and `error` kwargs into callables. |
| `BaseCheckpointSaver`, `BaseStore`, `BaseCache` | `libs/checkpoint/langgraph/` | Standalone persistence (`checkpoint/base/`), cross-thread key-value (`store/base/`), and write-cache (`cache/base/`) ABCs with zero `langgraph` install dependency. |
| `ToolNode`, `ToolRuntime`, `create_react_agent` | `libs/prebuilt/langgraph/prebuilt/` | Tool-dispatch node (`tool_node.py`) and prebuilt ReAct `StateGraph` assembly (`chat_agent_executor.py`) layered atop core runtime primitives. |

## Data Structures, Types, and Invariants

Every execution path converges on `Pregel`, which pairs a dictionary of `PregelNode` actors with versioned `BaseChannel` instances while isolating caller-visible dependencies inside `Runtime[ContextT]`.

```python
class Pregel(
    PregelProtocol[StateT, ContextT, InputT, OutputT],
    Generic[StateT, ContextT, InputT, OutputT],
):
    nodes: dict[str, PregelNode]
    channels: dict[str, BaseChannel | ManagedValueSpec]

    def __init__(
        self,
        *,
        nodes: dict[str, PregelNode | NodeBuilder],
        channels: dict[str, BaseChannel | ManagedValueSpec] | None,
        auto_validate: bool = True,
        # ...
        output_channels: str | Sequence[str],
        input_channels: str | Sequence[str],  # ...
    ) -> None:
        self.nodes = {  # (1)!
            k: v.build() if isinstance(v, NodeBuilder) else v for k, v in nodes.items()
        }
        self.channels = channels or {}
        # ...
        self.channels[TASKS] = Topic(Send, accumulate=False)  # (2)!
        if auto_validate:
            self.validate()  # (3)!
```

1. Normalizes `NodeBuilder` entries into `PregelNode` actors so direct `Pregel` graphs, `CompiledStateGraph`, and `@entrypoint` share one actor representation (**The Super-Step Loop**).
2. Reserves `TASKS` (`"__pregel_tasks"`) as `Topic(Send, accumulate=False)` on every graph for dynamic next-step `(PUSH, idx)` packets (**Send and Command**).
3. Calls `self.validate()` (`validate_graph`) immediately unless deferred; `StateGraph.compile()` sets `auto_validate=False` until nodes, edges, and branches are attached (**Graph to Pregel Compilation**).

`libs/langgraph/langgraph/runtime.py` defines the immutable execution envelope paired with that topology:

```python
@dataclass(frozen=True, slots=True)
class ExecutionInfo:
    checkpoint_id: str
    checkpoint_ns: str
    task_id: str
    thread_id: str | None = None
    run_id: str | None = None
    node_attempt: int = 1
    node_first_attempt_time: float | None = None

class RunControl:
    __slots__ = ("_drain_reason",)
    def request_drain(self, reason: str = "shutdown") -> None:  # (1)!
        self._drain_reason = reason

@dataclass(**_DC_KWARGS)
class Runtime(Generic[ContextT]):  # (2)!
    context: ContextT = field(default=None)
    store: BaseStore | None = field(default=None)
    stream_writer: StreamWriter = field(default=_no_op_stream_writer)
    heartbeat: Callable[[], None] = field(default=_no_op_heartbeat)
    previous: Any = field(default=None)
    execution_info: ExecutionInfo | None = field(default=None)  # (3)!
    server_info: ServerInfo | None = field(default=None)
    control: RunControl | None = field(default=None)
```

1. Records a cooperative shutdown reason via one attribute write; `PregelLoop` checks `control.drain_requested` between steps and raises `GraphDrained`.
2. Applies `_DC_KWARGS` (`kw_only=True, slots=True, frozen=True` in `types.py`) so subgraph `merge()` and per-task `override()` allocate new immutable instances.
3. Starts as `None` on the run-level `Runtime`, binding task coordinates in `_algo.py::prepare_single_task` before `_retry.py` patches attempt metadata (**Retries, Caching, and Timeouts**).

`libs/langgraph/langgraph/_internal/_constants.py` isolates internal engine callbacks and synthetic pending-write markers from caller state keys:

```python
INPUT = sys.intern("__input__")
INTERRUPT = sys.intern("__interrupt__")
RESUME = sys.intern("__resume__")
ERROR = sys.intern("__error__")
NO_WRITES = sys.intern("__no_writes__")
TASKS = sys.intern("__pregel_tasks")  # (1)!
RETURN = sys.intern("__return__")
PREVIOUS = sys.intern("__previous__")
# ...
CONFIG_KEY_SEND = sys.intern("__pregel_send")  # (2)!
CONFIG_KEY_READ = sys.intern("__pregel_read")
CONFIG_KEY_READ_STATE = sys.intern("__pregel_read_state")
CONFIG_KEY_CALL = sys.intern("__pregel_call")
CONFIG_KEY_CHECKPOINTER = sys.intern("__pregel_checkpointer")
CONFIG_KEY_STREAM = sys.intern("__pregel_stream")
CONFIG_KEY_CACHE = sys.intern("__pregel_cache")
CONFIG_KEY_SCRATCHPAD = sys.intern("__pregel_scratchpad")
CONFIG_KEY_RUNTIME = sys.intern("__pregel_runtime")
CONF = cast(Literal["configurable"], sys.intern("configurable"))  # (3)!
```

1. Interns reserved write channels so commit paths separate graph state updates from `Send` packets, interrupts, errors, and `@task` return records.
2. Interns `__pregel_*` keys stored under `config[CONF]` for task-local write buffers, `local_read` callbacks, `@task` call dispatchers, lent savers, and `Runtime` handles.
3. Interns `"configurable"` (`CONF`) as the transport dictionary queried by `get_runtime()`, `PregelLoop`, and `RunnableCallable`.

- **Three-Package Runtime Layering**: `langgraph-checkpoint` (`libs/checkpoint/`) depends only on `langchain-core` and `ormsgpack`; its ABCs avoid top-level `libs/langgraph` imports, deferring only `from langgraph.types import Send` in `jsonplus.py::_send_from_args`.
  `libs/langgraph/` never imports `langgraph.prebuilt`, while `libs/prebuilt/` layers `ToolNode` and agent graphs atop core primitives (**Checkpointing and Persistence**, **Prebuilt Agent and End-to-End Trace**).
- **Single-Engine Lowering Convergence**: Neither `StateGraph` nor `@entrypoint` runs a separate interpreter at invocation time.
  `StateGraph.compile()` builds `CompiledStateGraph(Pregel)` over schema channels and synthetic `branch:to:*` triggers (**State Schemas and Reducers**, **Graph to Pregel Compilation**), while `entrypoint.__call__()` builds a single-node `Pregel` over `START`, `END`, and `PREVIOUS` (**Functional API**).
- **Envelope Separation (`Runtime` vs. `RunnableConfig["configurable"]`)**: `Runtime[ContextT]` exposes eight typed fields (`context`, `store`, `stream_writer`, `heartbeat`, `previous`, `execution_info`, `server_info`, `control`) and omits `RunnableConfig`.
  Engine callbacks (`__pregel_*`) and `_CHECKPOINT_COORDINATE_KEYS` travel in `config[CONF]`, while `pregel/_validate.py::validate_graph` rejects channel, managed-value, and node names in `RESERVED`.
- **Protocol Polymorphism (`PregelProtocol`)**: `PregelProtocol` (`pregel/protocol.py`) specifies the abstract `Runnable` execution (`invoke`, `stream`, `ainvoke`, `astream`) and state API (`get_state`, `update_state`, `bulk_update_state`).
  Out-of-process transports like `RemoteGraph` (`pregel/remote.py`) implement `PregelProtocol` so parent graphs mount remote deployments identically to local subgraphs.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant SG as "StateGraph / entrypoint"
    participant P as "Pregel (main.py)"
    participant RT as "Runtime (runtime.py)"
    participant LP as "SyncPregelLoop (_loop.py)"
    participant AL as "_algo.py"
    participant RN as "PregelRunner (_runner.py)"
    participant RC as "RunnableCallable"
    SG->>P: "compile() / __call__() -> Pregel"
    P->>P: "invoke() -> stream()"
    P->>RT: "parent_runtime.merge(Runtime(...))"
    P->>LP: "SyncPregelLoop(input, StreamProtocol)"
    LP->>AL: "tick() -> prepare_next_tasks()"
    AL->>RT: "runtime.override(execution_info=...)"
    P->>RN: "runner.tick(tasks)"
    RN->>RC: "run_with_retry() -> proc.invoke()"
```

1. **`StateGraph.compile` / `entrypoint.__call__`** (`graph/state.py`, `func/__init__.py`):
   Lowers declarative or imperative definitions into a validated `Pregel` holding `PregelNode` actors, `BaseChannel` state (**Channels**), and strict msgpack `_serde_allowlist` types when enabled.
2. **`Pregel.invoke` / `Pregel.ainvoke`** (`pregel/main.py`):
   Delegates to `Pregel.stream` / `astream` (`stream_mode=["updates", "values"]` in `v1`, `"values"` in `v2`), returning raw output values (merging `__interrupt__` on suspension) or `GraphOutput[OutputT]` (**Streaming**).
3. **`Pregel._defaults` and `Runtime.merge`** (`pregel/main.py`, `runtime.py`):
   Resolves stream modes, checkpointer (`_resolve_checkpointer`), `store`, `cache`, and `durability` (default `"async"`).
   Coerces `context` via `_coerce_context`, merges any outer `Runtime` from `config[CONF][CONFIG_KEY_RUNTIME]`, and stores the merged `Runtime` back under `CONFIG_KEY_RUNTIME`.
4. **`SyncPregelLoop` / `AsyncPregelLoop` initialization** (`pregel/_loop.py`):
   Restores channel state from the checkpointer or `empty_checkpoint()`, maps initial input or `Command` writes, and attaches a `SyncQueue` / `AsyncQueue` sink inside `StreamProtocol` (**The Super-Step Loop**, **Checkpointing and Persistence**).
5. **`prepare_next_tasks` and `prepare_single_task`** (`pregel/_algo.py`):
   Selects ready `(PUSH, idx)` and `(PULL, name)` tasks, calling `runtime.override(...)` to bind `previous` (`checkpoint["channel_values"][PREVIOUS]`) and `ExecutionInfo` (`checkpoint_id`, `checkpoint_ns`, `task_id`, `thread_id`, `run_id`).
   Clones `RunnableConfig` via `patch_config` with task-local `CONFIG_KEY_SEND`, `CONFIG_KEY_READ`, `CONFIG_KEY_SCRATCHPAD`, and `CONFIG_KEY_RUNTIME` keys (**Interrupts, Replay, and Resume**).
6. **`PregelRunner.tick`, `run_with_retry`, and `RunnableCallable`** (`pregel/_runner.py`, `pregel/_retry.py`, `_internal/_runnable.py`):
   After `loop.match_cached_writes()` short-circuits cache hits, `runner.tick` dispatches tasks via `run_with_retry` / `arun_with_retry` (**Retries, Caching, and Timeouts**), injecting `Runtime` fields via `RunnableCallable` and staging writes in `PregelRunner.commit` before `loop.after_tick()`.

??? info "Under the hood: Functional API lowering and entrypoint.final split writes"
    `libs/langgraph/langgraph/func/__init__.py::entrypoint.__call__` compiles a decorated Python function directly into a single-node `Pregel` graph without constructing a `StateGraph`.
    Two mapper functions split `entrypoint.final(value=..., save=...)` return objects across `END` (caller output) and `PREVIOUS` (thread-persisted state injected into the next run), while `@task` calls inside the function body dynamically enqueue in-step `(PUSH, ..., Call)` futures (**Functional API**).

    ```python
    graph: Pregel[Any, ContextT, Any, Any] = Pregel(
        nodes={func.__name__: PregelNode(
            bound=bound, triggers=[START], channels=START,
            writers=[ChannelWrite([
                ChannelWriteEntry(END, mapper=_pluck_return_value),  # (1)!
                ChannelWriteEntry(PREVIOUS, mapper=_pluck_save_value),
            ])],
        )},
        channels={  # (2)!
            START: EphemeralValue(input_type),
            END: LastValue(output_type, END),
            PREVIOUS: LastValue(save_type, PREVIOUS),
        },
        input_channels=START, output_channels=END, stream_channels=END, stream_mode="updates", stream_eager=True,
    )
    ```

    1. Extracts `.value` for `END` and `.save` for `PREVIOUS` when the function returns `entrypoint.final`, or passes plain return values unmodified to both channels.
    2. Allocates the minimal three-channel topology where `START` clears after input consumption, `END` holds the invocation result, and `PREVIOUS` persists across checkpoints on the same `thread_id`.

??? info "Under the hood: Signature-driven parameter injection vs. get_runtime()"
    When `coerce_to_runnable` or `get_runnable_for_entrypoint` wraps a callable in `libs/langgraph/langgraph/_internal/_runnable.py::RunnableCallable`, `__init__` inspects `inspect.signature(...)` once against `KWARGS_CONFIG_KEYS` (`config`, `writer`, `store`, `previous`, `runtime`, `error`) and caches matching parameter bindings in `self.func_accepts`.
    At task execution time, `RunnableCallable` reads `config[CONF][CONFIG_KEY_RUNTIME]` to supply `runtime` or unpack attributes like `stream_writer` and `store` directly as keyword arguments.
    Helper functions invoked deeper on the call stack without parameter forwarding retrieve the identical task-scoped instance via `libs/langgraph/langgraph/runtime.py::get_runtime`, which reads `get_config()[CONF].get(CONFIG_KEY_RUNTIME)` from LangChain's active `ContextVar`.

??? info "Under the hood: Parent Runtime inheritance and checkpointer lending"
    Nested graph invocations (**Subgraphs**) inherit runtime services and persistence state through `config[CONF]` in `libs/langgraph/langgraph/pregel/main.py`.
    `_coerce_parent_runtime` normalizes any outer `CONFIG_KEY_RUNTIME` object (including server graph-factory seeds carrying only `.context`) before `parent_runtime.merge(runtime)` preserves parent `context`, `store`, `stream_writer`, `heartbeat`, and `RunControl` whenever the child run leaves them unset.
    Independently, `Pregel._resolve_checkpointer` returns `None` when `self.checkpointer is False`, borrows `config[CONF][CONFIG_KEY_CHECKPOINTER]` when a parent lends its saver to a child, and raises `RuntimeError` if `checkpointer=True` is configured on a root graph rather than a subgraph.
