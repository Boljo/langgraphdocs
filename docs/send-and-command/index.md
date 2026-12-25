# Send and Command

`Send` and `Command` extend static **Graph to Pregel Compilation** routing by scheduling dynamic
per-payload tasks and coupling state updates with control transitions in one return value.
`Send` packets enter the reserved `TASKS` (`__pregel_tasks`) channel to spawn next-step
`(PUSH, idx)` tasks, while `Command` splits `update` and `goto` writes across
`libs/langgraph/langgraph/types.py`, `libs/langgraph/langgraph/graph/state.py`,
`libs/langgraph/langgraph/pregel/_algo.py`, and `libs/langgraph/langgraph/pregel/_io.py`.

## Conceptual Model

Whereas standard edges trigger `(PULL, name)` tasks that read shared state **Channels**, `Send`
decouples task cardinality and input payload from graph-wide state by queuing `Send(node, arg)`
packets in `TASKS` (`Topic(Send, accumulate=False)`). Returning `Command(update=..., goto=...)`
from a node—or passing `Command` to `invoke()`—unifies state writes with `branch:to:target` PULL
routing and `TASKS` PUSH fan-out on one commit path.

```mermaid
flowchart TD
    NodeCmd["Node return: Command(update, goto)"] -->|"_get_updates"| StateCh["State channels"]
    NodeCmd -->|"_control_branch (str)"| BranchCh["branch:to:target channel"]
    NodeCmd -->|"_control_branch (Send)"| TasksCh["TASKS: Topic(Send, accumulate=False)"]
    Branch["Conditional branch"] -->|"BranchSpec._finish"| TasksCh
    TopCmd["Top-level input: Command"] -->|"map_command (NULL_TASK_ID)"| StateCh
    TopCmd -->|"map_command (str)"| BranchCh
    TopCmd -->|"map_command (Send)"| TasksCh
    BranchCh -->|"prepare_single_task"| PullTask["Next step: (PULL, name) reads state"]
    TasksCh -->|"prepare_push_task_send"| PushTask["Next step: (PUSH, idx) gets Send.arg"]
```

## Core Mechanism

In `CompiledStateGraph.attach_node`, every node attaches two `ChannelWriteTupleEntry` mappers:
`_get_updates` (or `_get_root`) extracts state tuples via `Command._update_as_tuples()`, while
`_control_branch` converts `Command.goto` into `("branch:to:<node>", None)` writes for node names
or `(TASKS, packet)` writes for `Send` objects. Because runtime `goto` values are opaque at
compile time, `Command[Literal[...]]` return annotations (or `add_node(..., destinations=...)`)
populate `StateNodeSpec.ends` for `StateGraph.validate()` and `_control_static` graph metadata.

During the next Plan phase in **The Super-Step Loop**, `prepare_next_tasks` reads
`channels[TASKS]` before PULL triggers, calling `prepare_push_task_send` so each `(PUSH, idx)`
task receives `packet.arg` directly and folds outputs via **State Schemas and Reducers** in
`apply_writes`. Top-level `Command` inputs pass through `_io.py::map_command` in
`PregelLoop._first` to commit `NULL_TASK_ID` writes before the first `tick()`. Sibling concepts
cover `Command(resume=...)` (**Interrupts, Replay, and Resume**), `Command(graph=Command.PARENT)`
(**Subgraphs**), and in-step `(PUSH, ..., Call)` futures (**Functional API**).

```python
import operator
from typing import Annotated, Literal, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, Send

class MapReduceState(TypedDict):
    items: list[str]
    results: Annotated[list[str], operator.add]

def dispatch(state: MapReduceState) -> Command[Literal["worker", "__end__"]]:  # (1)!
    if not state["items"]:
        return Command(update={"results": ["empty"]}, goto=END)  # (2)!
    packets = [Send("worker", {"item": x}) for x in state["items"]]  # (3)!
    return Command(goto=packets)

def worker(payload: dict[str, str]) -> Command[Literal["summarize"]]:
    return Command(update={"results": [payload["item"].upper()]}, goto="summarize")  # (4)!

builder = StateGraph(MapReduceState)
builder.add_node("dispatch", dispatch)
builder.add_node("worker", worker)
builder.add_node("summarize", lambda s: {"results": [f"count={len(s['results'])}"]})
builder.add_edge(START, "dispatch")
graph = builder.compile()
```

1. `StateGraph.add_node` inspects `Command[Literal[...]]` return hints (or `destinations`) to populate `StateNodeSpec.ends` for `StateGraph.validate()` and `_control_static`.
2. `_get_updates` extracts `Command.update` tuples while `_control_branch` emits zero `branch:to:*` writes when `goto` equals `END`.
3. Each `Send(node, arg, *, timeout=None)` packet enters `TASKS` (`Topic(Send, accumulate=False)`) and schedules next step as `(PUSH, idx)`.
4. Parallel `worker` PUSH tasks fold `results` via `BinaryOperatorAggregate` and write `("branch:to:summarize", None)`, coalescing into one `summarize` PULL task.

| Origin / Form | Lowering & Target Channel | Next-Step Runtime Effect |
| :--- | :--- | :--- |
| Conditional branch returning `Send(node, arg)` | `BranchSpec._finish` (`libs/langgraph/langgraph/graph/_branch.py`) writes `(TASKS, Send)`; rejects `Send(END, ...)` with `InvalidUpdateError` | `prepare_push_task_send` schedules `(PUSH, idx)` with `input=packet.arg` |
| Node returning `Command(update=..., goto="x")` | `_get_updates` writes state channels; `_control_branch` writes `("branch:to:x", None)` | State reducers apply; `"x"` triggers as a `(PULL, "x")` task |
| Node returning `Command(update=..., goto=Send(...))` | `_get_updates` writes state channels; `_control_branch` writes `(TASKS, Send)` | State reducers apply; target schedules as a `(PUSH, idx)` task |
| Node returning `Command(goto=END)` | `_control_branch` skips `END` without emitting a channel write | No downstream `branch:to:*` trigger fires from this path |
| `Command[Literal[...]]` or `destinations=...` | `add_node` sets `StateNodeSpec.ends`; `attach_node` sets `static=_control_static(node.ends)` | `StateGraph.validate()` checks targets; `get_static_writes` exposes edges for rendering |
| Top-level `invoke(Command(update=..., goto=...))` | `PregelLoop._first` calls `map_command`, emitting `NULL_TASK_ID` writes | `apply_writes` commits `update` and `branch:to:*` or `TASKS` writes before the first `tick()` |

## Under the Hood

??? info "Under the hood: PUSH task identity, payload isolation, and CONFIG_KEY_READ_STATE"
    `libs/langgraph/langgraph/pregel/main.py::Pregel.__init__` registers
    `self.channels[TASKS] = Topic(Send, accumulate=False)`, so queued `Send` packets persist for
    one step transition before clearing on the next empty update. In
    `libs/langgraph/langgraph/pregel/_algo.py::prepare_push_task_send`, each packet at index `idx`
    receives an `_xxhash_str` (`xxh3_128_hexdigest`) `task_id` over
    `(checkpoint_id_bytes, checkpoint_ns, str(step), packet.node, PUSH, str(idx))`, a translated
    path `(PUSH, idx, False)` (`False` marks a non-`Call` task so interrupts surface directly),
    and an optional `packet.timeout` override.

    Because `PregelExecutableTask.input` is `packet.arg` rather than the node's declared state
    channels, `prepare_push_task_send` binds `CONFIG_KEY_READ_STATE` (`__pregel_read_state`) to
    `partial(_proc_input, proc, ...)`, whereas `(PULL, name)` tasks bind `CONFIG_KEY_READ_STATE`
    to `None`. Runtime consumers that require full graph state inside a `Send`-invoked node read
    through `CONFIG_KEY_READ_STATE` without polluting `packet.arg`.

??? info "Under the hood: Dual ChannelWriteTupleEntry lowering and UntrackedValue sanitization"
    `libs/langgraph/langgraph/pregel/_write.py::ChannelWrite.do_write` rejects explicit
    `ChannelWriteEntry(TASKS, ...)` writes with `InvalidUpdateError`, ensuring only `Send`
    instances lowered by `_assemble_writes` or `_control_branch` tuples reach `TASKS`. In
    `libs/langgraph/langgraph/graph/state.py`, the `_get_updates` and `_control_branch` mappers
    wired by `CompiledStateGraph.attach_node` also accept sequences mixing dicts and `Command`
    objects for multi-command returns. When the graph has any `UntrackedValue` channel
    (`_has_untracked_channels`), `PregelLoop.put_writes` and `PregelLoop._put_checkpoint` in
    `libs/langgraph/langgraph/pregel/_loop.py` pass persisted `Send` packets through
    `_algo.py::sanitize_untracked_values_in_send` to strip top-level `UntrackedValue` keys from
    `dict` `packet.arg` payloads.

??? info "Under the hood: Top-level Command inputs and NULL_TASK_ID writes"
    When `Pregel.invoke()` or `stream()` receives a `Command` on an existing checkpoint
    (`is_resuming=True`), `PregelLoop._first` (`libs/langgraph/langgraph/pregel/_loop.py`)
    translates it via `pregel/_io.py::map_command` into pending writes tagged with
    `NULL_TASK_ID` (`"00000000-0000-0000-0000-000000000000"`). `map_command` rejects
    `Command.PARENT` with `InvalidUpdateError`, maps `goto` entries to `(TASKS, send)` or
    `("branch:to:<node>", START)` (raising `TypeError` otherwise), emits `(RESUME, cmd.resume)`
    when present, and expands `cmd.update` via `Command._update_as_tuples()`. `PregelLoop._first`
    then applies `PregelTaskWrites((), INPUT, null_writes, [])`, whose empty `triggers` tuple
    keeps `bump_step = False` so untouched ephemeral channels do not clear before the next
    `tick()` plans tasks.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Send and Command — Internals](internals.md) for the symbol-to-file source map, `Send` and `Command` slot layouts and channel invariants, and the step-by-step execution trace across `attach_node`, `map_command`, and `prepare_push_task_send`.
