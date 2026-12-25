# Architecture Overview

LangGraph executes stateful multi-actor workflows on `Pregel` (`libs/langgraph/langgraph/pregel/main.py`), a Bulk Synchronous Parallel (BSP) engine where isolated `PregelNode` actors communicate exclusively through versioned channels across discrete super-step barriers. Every authoring surface—declarative `StateGraph`, imperative `@entrypoint`, and direct `NodeBuilder` assembly—lowers onto this single runtime while binding run-scoped dependencies in `Runtime[ContextT]` (`libs/langgraph/langgraph/runtime.py`) and delegating storage protocols to `libs/checkpoint/`.

## Conceptual Model

Three workspace packages separate core execution (`langgraph` 1.3.6), persistence and cache protocols (`langgraph-checkpoint` 4.4.2), and higher-level tool and agent graphs (`langgraph-prebuilt` 1.2.0). Regardless of how a workflow is defined, compilation produces a `Pregel` instance conforming to `PregelProtocol` that coordinates channel barriers, `Runtime[ContextT]` injection, and durable checkpointing.

```mermaid
flowchart LR
    Pre["langgraph-prebuilt (ToolNode)"] --> SG["StateGraph.compile()"]
    SG --> CSG["CompiledStateGraph(Pregel)"]
    CSG --> PRG["Pregel (PregelProtocol)"]
    EP["@entrypoint / @task"] --> PRG
    NB["NodeBuilder.build()"] --> PRG
    PRG --> CH["BaseChannel Super-Step State"]
    PRG --> RT["Runtime[ContextT] + CONF"]
    PRG --> CK["langgraph-checkpoint (Saver/Store)"]
```

## Core Mechanism

`libs/checkpoint/` defines standalone persistence, cross-thread key-value, write-cache, and `JsonPlusSerializer` contracts (`BaseCheckpointSaver`, `InMemorySaver`, `BaseStore`, `BaseCache`) without depending on `langgraph`. `libs/langgraph/` implements the BSP execution core (`Pregel`, `PregelNode`, `BaseChannel`) and lowers both `StateGraph` (`CompiledStateGraph(Pregel)`) and `@entrypoint` / `@task` onto it, while `libs/prebuilt/` layers `ToolNode` and ReAct agent graphs atop `StateGraph`.

At run time, `Pregel` isolates application dependencies from engine plumbing. Nodes and tasks receive a typed `Runtime[ContextT]` envelope (`context`, `store`, `stream_writer`, `heartbeat`, `previous`, `execution_info`, `server_info`, `control`), whereas `RunnableConfig["configurable"]` (`CONF` in `libs/langgraph/langgraph/_internal/_constants.py`) carries checkpoint coordinates (`thread_id`, `checkpoint_ns`, `checkpoint_id`, `checkpoint_map`) and reserved `__pregel_*` callbacks.

```python
from dataclasses import dataclass
from typing import TypedDict
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.func import entrypoint
from langgraph.graph import START, StateGraph
from langgraph.pregel import Pregel
from langgraph.runtime import Runtime

@dataclass
class Deps:
    tenant: str
class State(TypedDict):
    out: str

def step(state: State, runtime: Runtime[Deps]) -> dict[str, str]:  # (1)!
    assert runtime.execution_info is not None
    return {"out": f"{runtime.context.tenant}:{runtime.execution_info.task_id}"}

builder = StateGraph(State, context_schema=Deps).add_node("step", step).add_edge(START, "step")
declarative: Pregel = builder.compile()  # (2)!

@entrypoint(checkpointer=InMemorySaver(), context_schema=Deps)  # (3)!
def imperative(topic: str, *, runtime: Runtime[Deps]) -> str:
    return f"{runtime.context.tenant}:{topic}"
```

1. Signature reflection in `libs/langgraph/langgraph/_internal/_runnable.py` injects the task-scoped `Runtime[Deps]` carrying typed `context` and `ExecutionInfo`.
2. `StateGraph.compile()` (`libs/langgraph/langgraph/graph/state.py`) lowers schemas and edges into `CompiledStateGraph`, a direct `Pregel` subclass.
3. `@entrypoint` (`libs/langgraph/langgraph/func/__init__.py`) wraps a Python callable into a single-node `Pregel` instance wired to a `BaseCheckpointSaver` from `libs/checkpoint/`.

| Architectural Layer | Package & Module Path | Primary Symbols | Subsystem Scope |
| :--- | :--- | :--- | :--- |
| **Runtime Envelope** | `langgraph` (`runtime.py`, `pregel/protocol.py`, `_internal/_constants.py`) | `PregelProtocol`, `Runtime`, `ExecutionInfo`, `RunControl`, `CONF` | Structural runnable interface, typed run context, cooperative drain, and reserved `__pregel_*` plumbing (**Architecture Overview**). |
| **BSP Execution Core** | `langgraph` (`channels/*`, `pregel/main.py`, `pregel/_read.py`, `pregel/_loop.py`, `pregel/_algo.py`) | `BaseChannel`, `Pregel`, `NodeBuilder`, `PregelNode`, `PregelLoop` | Barrier state machines (**Channels**) and deterministic Plan–Execute–Update super-step scheduling (**The Super-Step Loop**). |
| **Declarative Graph Lowering** | `langgraph` (`graph/state.py`, `graph/message.py`, `managed/*`, `types.py`) | `StateGraph`, `CompiledStateGraph`, `ManagedValue`, `Send`, `Command` | Schema-to-channel mapping (**State Schemas and Reducers**), synthetic `branch:to:*` / `join:*` wiring (**Graph to Pregel Compilation**), and dynamic `(PUSH, idx)` routing (**Send and Command**). |
| **Persistence & Suspension** | `langgraph-checkpoint` (`checkpoint/*`, `checkpoint/serde/*`) + `langgraph` (`pregel/_checkpoint.py`, `types.py`) | `BaseCheckpointSaver`, `InMemorySaver`, `Checkpoint`, `interrupt` | `Checkpoint` v4 snapshots and `PendingWrite` logs (**Checkpointing and Persistence**) plus scratchpad-indexed suspension and replay (**Interrupts, Replay, and Resume**). |
| **Observation & Fault Policies** | `langgraph` (`pregel/protocol.py`, `pregel/_loop.py`, `pregel/_messages.py`, `pregel/_tools.py`, `pregel/_retry.py`, `types.py`) + `langgraph-checkpoint` (`cache/*`) | `StreamProtocol`, `DuplexStream`, `RetryPolicy`, `CachePolicy`, `TimeoutPolicy` | Zero-worker queue multiplexing across 8 stream modes (**Streaming**) and per-task memoization, retries, and async watchdogs (**Retries, Caching, and Timeouts**). |
| **Hierarchical Composition** | `langgraph` (`pregel/main.py`, `pregel/_retry.py`, `errors.py`, `_internal/_constants.py`, `_internal/_config.py`, `_internal/_replay.py`) | `NS_SEP`, `recast_checkpoint_ns`, `ReplayState`, `ParentCommand` | Namespaced checkpointer lending, cross-boundary interrupt/command bubble-up, and nested stream forwarding (**Subgraphs**). |
| **Imperative Lowering** | `langgraph` (`func/__init__.py`, `pregel/_call.py`, `pregel/_runner.py`) | `entrypoint`, `entrypoint.final`, `task`, `SyncAsyncFuture` | Single-node 3-channel `Pregel` lowering, in-step `(PUSH, ..., Call)` futures, and `RETURN` replay (**Functional API**). |
| **Agent & Tool Assembly** | `langgraph-prebuilt` (`prebuilt/tool_node.py`, `prebuilt/chat_agent_executor.py`) + `langgraph-checkpoint` (`store/*`) | `ToolNode`, `ToolRuntime`, `InjectedState`, `BaseStore`, `create_react_agent` | Signature-injected tool execution, cross-thread `BaseStore` handles, and multi-super-step ReAct execution (**Prebuilt Agent and End-to-End Trace**). |

## Under the Hood

??? info "Under the hood: Lowering StateGraph, @entrypoint, and NodeBuilder onto Pregel"
    `libs/langgraph/langgraph/pregel/main.py::Pregel.__init__` normalizes `nodes` into `PregelNode` actors and reserves `TASKS` (`"__pregel_tasks"`) before calling `self.validate()` (`validate_graph()`). `libs/langgraph/langgraph/graph/state.py::StateGraph.compile` instantiates `CompiledStateGraph(Pregel)` with `START: EphemeralValue(self.input_schema)`, attaches a hidden `START` `PregelNode` alongside each `StateNodeSpec`, and compiles edges into channel writers (**State Schemas and Reducers**, **Graph to Pregel Compilation**). By contrast, `libs/langgraph/langgraph/func/__init__.py::entrypoint.__call__` bypasses `StateGraph` and directly constructs a single-node `Pregel` wired to `START` (`EphemeralValue`), `END` (`LastValue`), and `PREVIOUS` (`LastValue`) with `stream_mode="updates"` and `stream_eager=True` (**Functional API**).

    ```python
    self.nodes = {  # (1)!
        k: v.build() if isinstance(v, NodeBuilder) else v for k, v in nodes.items()
    }
    self.channels = channels or {}
    if TASKS in self.channels and not isinstance(self.channels[TASKS], Topic):
        raise ValueError(
            f"Channel '{TASKS}' is reserved and cannot be used in the graph."
        )
    else:
        self.channels[TASKS] = Topic(Send, accumulate=False)  # (2)!
    ```

    1. Direct `NodeBuilder` definitions convert to `PregelNode` instances alongside nodes compiled by `StateGraph` or `@entrypoint`.
    2. Every `Pregel` instance reserves `TASKS` (`Topic(Send, accumulate=False)`) so dynamic `Send` packets share one uniform push channel.

??? info "Under the hood: Runtime[ContextT] envelope vs. reserved CONF keys"
    At run entry, `libs/langgraph/langgraph/pregel/main.py::Pregel.stream` (and `astream`) builds a `Runtime` carrying coerced `context`, `store`, `stream_writer`, `server_info`, and a cooperative `RunControl`, merges it with any parent runtime via `parent_runtime.merge(runtime)`, and stores it at `config[CONF][CONFIG_KEY_RUNTIME]` (`"__pregel_runtime"`). During task preparation, `libs/langgraph/langgraph/pregel/_algo.py::prepare_single_task` calls `runtime.override(...)` per task to bind `previous` and a frozen `ExecutionInfo`, while installing internal callbacks (`CONFIG_KEY_SEND`, `CONFIG_KEY_READ`, `CONFIG_KEY_SCRATCHPAD`, `CONFIG_KEY_CHECKPOINTER`) as sibling `__pregel_*` keys in `configurable`. Callables receive `Runtime` fields via compile-time signature matching in `libs/langgraph/langgraph/_internal/_runnable.py::KWARGS_CONFIG_KEYS` or via `get_runtime()`.

    ```python
    @dataclass(**_DC_KWARGS)
    class Runtime(Generic[ContextT]):
        context: ContextT = field(default=None)
        store: BaseStore | None = field(default=None)
        stream_writer: StreamWriter = field(default=_no_op_stream_writer)
        heartbeat: Callable[[], None] = field(default=_no_op_heartbeat)
        previous: Any = field(default=None)
        execution_info: ExecutionInfo | None = field(default=None)  # (1)!
        server_info: ServerInfo | None = field(default=None)
        control: RunControl | None = field(default=None)  # (2)!

    def get_runtime(context_schema: type[ContextT] | None = None) -> Runtime[ContextT]:
        return cast(Runtime[ContextT], get_config()[CONF].get(CONFIG_KEY_RUNTIME))  # (3)!
    ```

    1. `ExecutionInfo` remains `None` until `_algo.py::prepare_single_task` binds `checkpoint_id`, `checkpoint_ns`, `task_id`, `thread_id`, and `run_id` (while `_retry.py` patches `node_attempt` and `node_first_attempt_time`).
    2. `RunControl.request_drain()` records a lock-free `_drain_reason` inspected between super-steps to terminate cleanly with `GraphDrained`.
    3. `libs/langgraph/langgraph/runtime.py::get_runtime` reads `CONFIG_KEY_RUNTIME` from the active `RunnableConfig["configurable"]` context without explicit parameter forwarding.

??? info "Under the hood: PregelProtocol conformance and out-of-process boundaries"
    `libs/langgraph/langgraph/pregel/protocol.py::PregelProtocol` subclasses `langchain_core.runnables.Runnable` to define the structural execution and state-management interface (`invoke`, `ainvoke`, `stream`, `astream`, `get_state`, `get_state_history`, `update_state`, `bulk_update_state`, `get_graph`). `libs/langgraph/langgraph/pregel/remote.py::RemoteGraph` implements `PregelProtocol` over `langgraph-sdk` HTTP clients while stripping local `_CONF_DROPLIST` keys (`checkpoint_map`, `checkpoint_id`, `checkpoint_ns`, `__pregel_task_id`, `__pregel_strict_resume`) across network boundaries. Because parent graphs mount nested graphs through `PregelProtocol`, deployment and transport packages (`RemoteGraph`, `libs/sdk-py/`, `libs/sdk-js/`, `libs/cli/`) stay decoupled from the in-process `Pregel` engine.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Architecture Overview — Internals](overview/internals.md) for the three-package symbol-to-file source map, `Runtime` and `CONF` data structures and invariants, and the step-by-step `invoke` / `stream` entry call graph.
