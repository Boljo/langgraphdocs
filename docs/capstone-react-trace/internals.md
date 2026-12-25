# Prebuilt Agent and End-to-End Trace — Internals

[← Prebuilt Agent and End-to-End Trace](index.md)

`ToolNode` dependency injection, `create_react_agent` `StateGraph` lowering, and multi-super-step `Pregel` execution span `libs/prebuilt/langgraph/prebuilt/` (`tool_node.py`, `chat_agent_executor.py`) and `libs/langgraph/langgraph/` (`graph/state.py`, `pregel/_loop.py`, `pregel/_algo.py`, `pregel/_task_status.py`).

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `ToolNode` | `libs/prebuilt/langgraph/prebuilt/tool_node.py` | `RunnableCallable` executing tool calls concurrently with argument injection, `wrap_tool_call` middleware, and `Command` output merging. |
| `_InjectedArgs` / `_get_all_injected_args` | `libs/prebuilt/langgraph/prebuilt/tool_node.py` | Init-time reflection table mapping `InjectedState`, `InjectedStore`, and `ToolRuntime` parameters per registered tool. |
| `ToolRuntime` / `InjectedState` / `InjectedStore` | `libs/prebuilt/langgraph/prebuilt/tool_node.py` | `InjectedToolArg` markers supplying graph state, `BaseStore`, `StreamWriter`, `RunnableConfig`, and `tool_call_id` outside model schemas. |
| `ToolCallRequest` / `ToolCallWithContext` | `libs/prebuilt/langgraph/prebuilt/tool_node.py` | Immutable interceptor request (`override()`) and `Send` payload bundling a `ToolCall` with an inlined state snapshot. |
| `create_react_agent` / `AgentState` | `libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py` | Canonical in-repo `StateGraph` factory and `add_messages` + `RemainingSteps` schema (carrying v1.0 deprecation markers). |
| `call_model` / `_are_more_steps_needed` | `libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py` | `"agent"` node callable validating message pairings, invoking the bound model, and guarding step budget before tool dispatch. |
| `should_continue` | `libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py` | Conditional branch router emitting parallel `Send("tools", ToolCallWithContext(...))` packets in `version="v2"` or `END`. |
| `CompiledStateGraph.attach_branch` | `libs/langgraph/langgraph/graph/state.py` | Appends `BranchSpec` writer using `ChannelRead.do_read(..., fresh=True)` so `should_continue` reads uncommitted node updates. |
| `prepare_next_tasks` / `prepare_push_task_send` | `libs/langgraph/langgraph/pregel/_algo.py` | Reads `TASKS` (`__pregel_tasks`) to build `(PUSH, idx)` `PregelExecutableTask` instances with `_xxhash_str` (`xxh3_128_hexdigest`) IDs. |
| `_reapply_writes_to_succeeded_nodes` / `read_task_statuses` | `libs/langgraph/langgraph/pregel/_loop.py`, `libs/langgraph/langgraph/pregel/_task_status.py` | Restores completed sibling PUSH task writes from `checkpoint_pending_writes` on resume without re-executing finished tools. |

## Data Structures, Types, and Invariants

`ToolNode` precomputes parameter injection mappings at initialization and wraps per-call execution in `ToolCallWithContext` and `ToolCallRequest`. In `chat_agent_executor.py`, `create_react_agent` and `AgentState` carry `@deprecated(..., category=LangGraphDeprecatedSinceV10)` markers pointing to `langchain.agents.create_agent` while remaining the canonical in-repo agent `StateGraph` assembly.

```python
# libs/prebuilt/langgraph/prebuilt/tool_node.py
class ToolCallWithContext(TypedDict):
    tool_call: ToolCall
    __type: Literal["tool_call_with_context"]  # (1)!
    state: Any

@dataclass
class _InjectedArgs:
    state: dict[str, str | None]  # (2)!
    store: str | None
    runtime: str | None
    all_injected_keys: set[str]
    _optional_state_args: set[str]

@dataclass
class ToolCallRequest:
    tool_call: ToolCall
    tool: BaseTool | None
    state: Any
    runtime: ToolRuntime
    def override(self, **overrides: Unpack[_ToolCallRequestOverrides]) -> ToolCallRequest:
        request = replace(self, **overrides)  # (3)!
        if "state" in overrides and isinstance(request.runtime, ToolRuntime):
            request = replace(request, runtime=replace(request.runtime, state=request.state))
        return request
```

1. Discriminator key separating `version="v2"` `Send` payloads from regular `dict` state in `_parse_input` and `_extract_state`.
2. Maps tool parameter names to a state field (`str`) or full state (`None`), precomputed once per tool by `_get_all_injected_args`.
3. Returns an immutable copy and synchronizes `request.runtime.state` whenever `state` is replaced.

```python
# libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py
@deprecated("AgentState has been moved to `langchain.agents`...", category=LangGraphDeprecatedSinceV10)
class AgentState(TypedDict):  # (1)!
    messages: Annotated[Sequence[BaseMessage], add_messages]
    remaining_steps: NotRequired[RemainingSteps]

def should_continue(state: StateSchema) -> str | list[Send]:
    messages = _get_state_value(state, "messages")
    last_message = messages[-1]
    if not isinstance(last_message, AIMessage) or not last_message.tool_calls:
        # ... post_model_hook and response_format checks elided ...
        return END
    if version == "v1":
        return "tools"
    if post_model_hook is not None:  # (2)!
        return "post_model_hook"
    return [
        Send(  # (3)!
            "tools",
            ToolCallWithContext(__type="tool_call_with_context", tool_call=call, state=state),
        )
        for call in last_message.tool_calls
    ]
```

1. Lowers `messages` onto `BinaryOperatorAggregate(..., add_messages)` (**State Schemas and Reducers**) and `remaining_steps` onto `RemainingSteps` (`RemainingStepsManager`).
2. When `post_model_hook` is set in `version="v2"`, `"agent"` routes to `"post_model_hook"` first, where `post_model_hook_router` dispatches unresolved calls.
3. When `post_model_hook` is `None` in `version="v2"`, `should_continue` attaches directly to `"agent"` and writes `Send` packets into `TASKS`.

```python
# libs/langgraph/langgraph/pregel/_task_status.py & pregel/_loop.py
CONTROL_WRITES = frozenset((ERROR, ERROR_SOURCE_NODE, INTERRUPT, RESUME))

@dataclass(frozen=True, slots=True)
class TaskStatus:
    output: tuple[tuple[str, Any], ...] = ()  # (1)!
    interrupts: tuple[Interrupt, ...] = ()
    error: BaseException | None = None

    @property
    def finished(self) -> bool:
        return bool(self.output)

def _reapply_writes_to_succeeded_nodes(self, tasks: Mapping[str, PregelExecutableTask]) -> None:
    writes = (w for w in self.checkpoint_pending_writes if w[0] in tasks)
    for tid, status in read_task_statuses(writes).items():
        tasks[tid].writes.extend(status.output)  # (2)!
        self._reapplied_task_ids.add(tid)
```

1. Non-control channel writes (`messages`, `branch:to:agent`, `NO_WRITES`); empty when a task paused at `INTERRUPT` before committing output.
2. Restores finished sibling outputs onto `task.writes` so `Pregel.stream` (`not t.writes`) excludes completed PUSH tasks from `PregelRunner.tick` on resume.

These structures enforce four runtime invariants across tool execution and routing:

- **Injection Forgery Stripping**: `_inject_tool_args` strips all `all_injected_keys` from `tool_call["args"]` before merging `state`, `store`, and `ToolRuntime`, blocking forged `InjectedToolArg` inputs. On Pydantic failure, `_filter_validation_errors` removes injected fields before raising `ToolInvocationError`.
- **Control Exception Passthrough**: `_execute_tool_sync`, `_execute_tool_async`, `_run_one`, and `_arun_one` re-raise `GraphBubbleUp` (`GraphInterrupt`, `ParentCommand`) and `is_invalid_resume(exc)` before `handle_tool_errors` so mid-tool suspension (**Interrupts, Replay, and Resume**) and parent escapes (**Subgraphs**) never become error `ToolMessage` values.
- **Terminator Validation and Parent Coalescing**: `_validate_tool_command` and `_validate_tool_command_list` require local `Command` updates and command lists to carry a `ToolMessage` matching `tool_call["id"]` (unless emitting `[RemoveMessage(id=REMOVE_ALL_MESSAGES)]`). When multiple calls return `Command(graph=Command.PARENT, goto=[Send(...)])`, `_combine_tool_outputs` merges their `Send` lists into one parent `Command`.
- **Fresh Branch Reads and Guardless Joins**: `attach_branch` binds `ChannelRead.do_read(..., fresh=True)` (**Graph to Pregel Compilation**) so `should_continue` observes `call_model`'s uncommitted `AIMessage`. Static edge `add_edge("tools", "agent")` targets `branch:to:agent` (`EphemeralValue(Any, guard=False)` in **Channels**), allowing concurrent `ToolNode` PUSH tasks to write `("branch:to:agent", None)` without conflict.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant L as "PregelLoop"
    participant A as "_algo.py"
    participant M as "agent (call_model)"
    participant B as "should_continue"
    participant T0 as "ToolNode (PUSH 0)"
    participant T1 as "ToolNode (PUSH 1)"
    participant S as "BaseCheckpointSaver"

    L->>A: "apply_writes(START) [step=-1..0]"
    L->>M: "invoke(state) [step=1 PULL]"
    M->>B: "do_read(fresh=True)"
    B-->>L: "[Send('tools', a), Send('tools', b)]"
    L->>S: "put(C1, TASKS=[Send_0, Send_1])"
    L->>A: "prepare_push_task_send(0..1) [step=2]"
    par "Concurrent PUSH tasks"
        L->>T0: "_func(call_a) -> ToolMessage_A"
        T0->>S: "put_writes(T0, messages, branch)"
    and "Interrupting sibling"
        L->>T1: "_func(call_b) -> interrupt()"
        T1->>S: "put_writes(T1, INTERRUPT)"
    end
    L->>S: "put_writes(NULL_TASK_ID, RESUME)"
    L->>L: "_reapply_writes_to_succeeded_nodes(T0)"
    L->>T1: "re-run _func(call_b) -> ToolMessage_B"
    L->>A: "apply_writes([T0, T1])"
    L->>S: "put(C2) [step=2]"
    L->>M: "invoke(state) -> END [step=3 PULL]"
```

1. **Input Checkpoint and Entry Dispersion (`step = -1` to `step = 0`)** (`pregel/_loop.py::PregelLoop._first`, `tick`):
   `_first` maps initial `{"messages": [HumanMessage(...)]}` into `__start__` and saves Checkpoint `C_-1` (`source="input"`, `step=-1`). At `step=0`, the hidden `__start__` `PregelNode` (`TAG_HIDDEN`) disperses `HumanMessage` to `messages` and `("branch:to:agent", None)`, folded into Checkpoint `C0`.
2. **Model Turn and `Send` Fan-Out (`step = 1`)** (`chat_agent_executor.py::call_model`, `should_continue`):
   `call_model` runs `_validate_chat_history`, invokes the model, checks `_are_more_steps_needed`, and buffers `[AIMessage(tool_calls=[call_a, call_b])]`. Reading `fresh=True` state, `should_continue` emits two `Send("tools", ToolCallWithContext(...))` packets to `TASKS`, saved in Checkpoint `C1` (**Send and Command**, **Checkpointing and Persistence**).
3. **PUSH Task Preparation (`step = 2`)** (`pregel/_algo.py::prepare_next_tasks`, `prepare_push_task_send`):
   `prepare_next_tasks` reads `channels[TASKS]` to create `(PUSH, 0)` (`task_id = T0`) and `(PUSH, 1)` (`task_id = T1`) via `_xxhash_str(checkpoint_id_bytes, "tools", "2", "tools", PUSH, str(idx))`. Each `PregelExecutableTask` receives its `ToolCallWithContext` as `packet.arg`, `CONFIG_KEY_READ_STATE`, and an isolated `writes` deque (**The Super-Step Loop**).
4. **Concurrent Tool Execution and Mid-Tool `interrupt()` (`step = 2`)** (`tool_node.py::ToolNode._func`, `pregel/_runner.py::PregelRunner.commit`):
   Task `T0` injects `_InjectedArgs`, finishes Tool A, and records `(T0, "messages", [ToolMessage_A])` and `(T0, "branch:to:agent", None)` via `put_writes`. Task `T1` calls `interrupt(payload)` inside Tool B, raising `GraphInterrupt`; `commit` persists `(T1, INTERRUPT, (Interrupt(...),))` and `_suppress_interrupt` exits before `after_tick`, leaving `C1` as head with both pending write sets.
5. **Resume Hydration and Sibling Recovery (`step = 2` resumed)** (`pregel/_loop.py::_first`, `_reapply_writes_to_succeeded_nodes`):
   `invoke(Command(resume=answer), config)` reloads `C1` (`self.step = 2`, `is_resuming=True`, `is_replaying=False`) and records `(NULL_TASK_ID, RESUME, answer)` via `map_command` (or sets `CONFIG_KEY_RESUME_MAP` for `{interrupt_id: value}` dicts). `prepare_next_tasks` derives identical IDs `T0` and `T1`, and `_reapply_writes_to_succeeded_nodes` repopulates `tasks[T0].writes` while leaving `tasks[T1].writes` empty.
6. **Selective Re-Execution and Deterministic Merge (`step = 2` to `step = 3`)** (`pregel/_loop.py::PregelLoop.tick`, `pregel/main.py::Pregel.stream`, `pregel/_algo.py::apply_writes`):
   `PregelLoop.tick` emits `T0`'s reapplied writes via `output_writes(..., cached=True)` (**Streaming**), and `Pregel.stream` passes `[t for t in loop.tasks.values() if not t.writes]` to `PregelRunner.tick`, re-executing only `T1` where `interrupt()` consumes `RESUME` from `PregelScratchpad` to return `ToolMessage_B`. `after_tick` orders `[T0, T1]` by `writes_sort_key(task_path_str(t.path))`, folds `[ToolMessage_A, ToolMessage_B]` into `messages`, and saves `C2`, triggering `"agent"` at `step=3` to `END` (`C3`).

??? info "Under the hood: Send state resolution via ToolCallWithContext vs. CONFIG_KEY_READ_STATE"
    `create_react_agent(..., version="v2")` embeds a state snapshot inside
    `ToolCallWithContext`, which `ToolNode._extract_state` reads directly from
    `input["state"]`. When custom graphs dispatch bare `Send("tools", [tool_call])`
    payloads without inlined state, `prepare_push_task_send`
    (`libs/langgraph/langgraph/pregel/_algo.py`) binds `CONFIG_KEY_READ_STATE`
    (`__pregel_read_state`) to `partial(_proc_input, proc, ...)` so `ToolNode`
    reconstructs schema-coerced state from channels on demand without duplicating
    full state inside `TASKS` checkpoint blobs.

    ```python
    # libs/prebuilt/langgraph/prebuilt/tool_node.py
    def _extract_state(
        self, input: list[AnyMessage] | dict[str, Any] | BaseModel, config: RunnableConfig
    ) -> list[AnyMessage] | dict[str, Any] | BaseModel:
        if isinstance(input, dict) and input.get("__type") == "tool_call_with_context":
            return input["state"]  # (1)!
        if isinstance(input, list) and input and isinstance(input[-1], dict) and input[-1].get("type") == "tool_call":
            conf = config.get(CONF, {})
            if (read_state := conf.get(CONFIG_KEY_READ_STATE)) is not None:
                return read_state()  # (2)!
            read = conf.get(CONFIG_KEY_READ)
            if read is None:
                return {}
            return cast("dict[str, Any]", read(list(read.args[1]), True))
        return input
    ```

    1. Fast path for `ToolCallWithContext` `Send` payloads generated by `create_react_agent(..., version="v2")`.
    2. Lazy channel read via `CONFIG_KEY_READ_STATE` (with `CONFIG_KEY_READ` fallback) for bare `list[ToolCall]` `Send` payloads.

??? info "Under the hood: Deferred validation and multi-call retries in wrap_tool_call"
    In `libs/prebuilt/langgraph/prebuilt/tool_node.py::ToolNode._run_one` and
    `_arun_one`, `self.tools_by_name.get(call["name"])` passes `tool=None` into
    `ToolCallRequest` without failing immediately. Unregistered-tool validation
    via `_validate_tool_call` is deferred until `_execute_tool_sync` /
    `_execute_tool_async`, enabling a `wrap_tool_call(request, execute)`
    interceptor to fulfill dynamic tools, short-circuit from cache, or invoke the
    stateless `execute(request.override(...))` callback multiple times across retries.

??? info "Under the hood: RemainingSteps soft termination vs. GraphRecursionError"
    `RemainingSteps` (`RemainingStepsManager.get` in `libs/langgraph/langgraph/managed/is_last_step.py`)
    evaluates `scratchpad.stop - scratchpad.step` dynamically whenever `_proc_input`
    materializes `AgentState` for `"agent"`. In
    `libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py::_are_more_steps_needed`,
    if the model returns `tool_calls` when `remaining_steps < 2` (or `< 1` when
    every requested tool sets `return_direct=True`), `call_model` substitutes a
    tool-free `AIMessage` preserving `response.id` so `should_continue` routes to
    `END` instead of hitting `self.step > self.stop` (`status="out_of_steps"` in `PregelLoop.tick`, raising `GraphRecursionError` in `Pregel.stream`).
