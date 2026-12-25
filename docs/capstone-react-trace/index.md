# Prebuilt Agent and End-to-End Trace

`create_react_agent` (`libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py`) and `ToolNode`
(`libs/prebuilt/langgraph/prebuilt/tool_node.py`) assemble a tool-calling loop onto a `CompiledStateGraph`
executing across isolated Bulk Synchronous Parallel super-steps. Although `create_react_agent` and
`AgentState` carry v1.0 deprecation markers pointing to `langchain.agents.create_agent`, they remain the
canonical in-repo `StateGraph` assembly alongside `ToolNode`. Tracing one run end to end connects schema
reducers, `Send` fan-out, runtime injection, mid-tool `interrupt()` suspension, and partial-step resume recovery.

## Conceptual Model

In default `version="v2"` mode without `post_model_hook`, `create_react_agent` attaches `should_continue`
directly to `agent` to fan out parallel `Send("tools", ToolCallWithContext(...))` PUSH tasks, whereas setting
`post_model_hook` routes `agent` through `post_model_hook` first. Across super-steps, **The Super-Step Loop**,
**Send and Command**, **Checkpointing and Persistence**, and **Interrupts, Replay, and Resume** coordinate
execution so a mid-tool `interrupt()` preserves completed sibling tool writes on resume.

```mermaid
flowchart LR
    Start["__start__ (step 0)"] --> Agent1["agent: call_model (step 1)"]
    Agent1 -->|"should_continue -> TASKS"| Push0["tools: PUSH 0 ok (step 2)"]
    Agent1 -->|"should_continue -> TASKS"| Push1["tools: PUSH 1 interrupt()"]
    Push0 -->|"PendingWrite saved"| Resume["Command(resume=...)"]
    Push1 -->|"INTERRUPT saved"| Resume
    Resume -->|"reapply PUSH 0"| Push1R["tools: PUSH 1 rerun (step 2)"]
    Push1R -->|"branch:to:agent"| Agent2["agent: final synthesis (step 3)"]
    Agent2 -->|"should_continue -> END"| EndNode["__end__ (done)"]
```

## Core Mechanism

`create_react_agent` compiles `AgentState`, an `agent` node (`RunnableCallable(call_model, acall_model)`), and
a `tools` node (`ToolNode`) into a `CompiledStateGraph` with synthetic `branch:to:agent` and `branch:to:tools`
`EphemeralValue` triggers (**Channels**). When `call_model` appends an `AIMessage` containing `tool_calls`, the
attached conditional branch `should_continue` evaluates fresh intra-task state before the super-step commits.
Unless `return_direct` tools require `route_tool_responses`, a static edge from `tools` back to `entrypoint`
(`agent` by default, or `pre_model_hook`) appends `ChannelWriteEntry(f"branch:to:{entrypoint}", None)` to every `ToolNode` task.

```python
class AgentState(TypedDict):  # (1)!
    messages: Annotated[Sequence[BaseMessage], add_messages]
    remaining_steps: NotRequired[RemainingSteps]

def should_continue(state: StateSchema) -> str | list[Send]:
    messages = _get_state_value(state, "messages")
    last_message = messages[-1]
    if not isinstance(last_message, AIMessage) or not last_message.tool_calls:
        # ... post_model_hook and response_format routing elided
        return END
    if version == "v1":
        return "tools"
    if post_model_hook is not None:
        return "post_model_hook"
    return [  # (2)!
        Send(
            "tools",
            ToolCallWithContext(
                __type="tool_call_with_context", tool_call=call, state=state
            ),
        )
        for call in last_message.tool_calls
    ]
```

1. `AgentState` lowers `messages` onto a `BinaryOperatorAggregate` channel backed by `add_messages` (**State Schemas and Reducers**) and computes `remaining_steps` dynamically from `PregelScratchpad` via `RemainingSteps` (`RemainingStepsManager` `ManagedValue`).
2. In `version="v2"` with `post_model_hook=None`, `should_continue` reads uncommitted `agent` writes via `ChannelRead.do_read(..., fresh=True)` (**Graph to Pregel Compilation**) and emits one `Send` packet per tool call into `TASKS` (`__pregel_tasks`), whereas `version="v1"` schedules one `"tools"` PULL task.

In a two-tool `invoke()` run compiled with `InMemorySaver`, `(PUSH, 0)` completes while `(PUSH, 1)` calls `interrupt()`, resuming via `Command(resume=...)` across `PregelLoop._first`, `tick`, and `after_tick` (`libs/langgraph/langgraph/pregel/_loop.py`).

| Super-Step | Scheduled Tasks & Triggers | Key Runtime Action | Channel & Persistence Outcome |
| :--- | :--- | :--- | :--- |
| `step = -1` (input) | None (`PregelLoop._first`) | `map_input` writes caller payload to `__start__` (`START`). | Saves `source="input"` checkpoint (`__start__` v1). |
| `step = 0` | `(PULL, "__start__")` on `__start__` | Hidden `START` node disperses `HumanMessage` and triggers `agent`. | `messages` v2, `branch:to:agent` v2; `__start__` cleared; saves `step=0`. |
| `step = 1` | `(PULL, "agent")` on `branch:to:agent` | `call_model` emits 2 `tool_calls`; `should_continue` emits 2 `Send` packets. | `messages` v3, `__pregel_tasks` (`TASKS`) v3; `branch:to:agent` cleared; saves `step=1`. |
| `step = 2` (attempt 1) | `(PUSH, 0)` & `(PUSH, 1)` on `TASKS` | `PUSH 0` commits `ToolMessage`; `PUSH 1` calls `interrupt()` (`GraphInterrupt`). | Head stays at `step=1` checkpoint with `PendingWrite` logs for `PUSH 0` and `INTERRUPT`. |
| `step = 2` (resume) | `(PUSH, 0)` & `(PUSH, 1)` on `TASKS` | `_first` records `RESUME`; `_reapply_writes_to_succeeded_nodes` skips `PUSH 0`; `PUSH 1` reruns. | Both `ToolMessage` writes fold in path order (`messages` v4, `branch:to:agent` v4); saves `step=2`. |
| `step = 3` | `(PULL, "agent")` on `branch:to:agent` | `_validate_chat_history` passes; `call_model` emits final `AIMessage`; branch returns `END`. | `messages` v5; `branch:to:agent` cleared; `finish()` runs; saves `step=3`. |
| `step = 4` (exit) | None (`prepare_next_tasks` empty) | `PregelLoop.tick` observes `not self.tasks` and sets `status="done"`. | `read_channels` returns final `messages` state from `step=3` checkpoint. |

## Under the Hood

??? info "Under the hood: ToolNode dependency injection and error boundaries"
    At initialization, `libs/prebuilt/langgraph/prebuilt/tool_node.py::_get_all_injected_args` reflects each
    tool's schema and signature into an `_InjectedArgs` map covering `InjectedState`, `InjectedStore`, and
    `ToolRuntime` (which also exposes `emit_output_delta` via `_tool_call_writer` for **Streaming**). Before
    invocation, `ToolNode._run_one` wraps the call in an immutable `ToolCallRequest` (`override()`) for optional
    `wrap_tool_call` middleware, and `_inject_tool_args` strips any model-supplied keys in `all_injected_keys`
    before merging runtime state, store, and `ToolRuntime` handles.

    ```python
    injected_call = self._inject_tool_args(call, request.runtime, tool)  # (1)!
    call_args = {**injected_call, "type": "tool_call"}
    try:
        try:
            response = tool.invoke(call_args, config)
        except ValidationError as exc:
            if is_invalid_resume(exc):
                raise
            injected = self._injected_args.get(call["name"])
            filtered_errors = _filter_validation_errors(exc, injected)
            raise ToolInvocationError(call["name"], exc, call["args"], filtered_errors) from exc
        return self._normalize_tool_response(response, request.tool_call, input_type)
    except GraphBubbleUp:  # (2)!
        raise
    ```

    1. `_filter_validation_errors` strips injected parameter names and values so `ToolInvocationError` feedback exposes only model-controlled arguments.
    2. `GraphBubbleUp` (`GraphInterrupt`, `ParentCommand`) and `is_invalid_resume` errors always propagate past `handle_tool_errors` instead of converting into error `ToolMessage` objects.

??? info "Under the hood: RemainingSteps guard, hook topology, and Command merging"
    Inside `chat_agent_executor.py::call_model`, `_validate_chat_history` verifies every prior
    `AIMessage.tool_calls` entry has a matching `ToolMessage` before invoking the model, and
    `_are_more_steps_needed` checks `RemainingSteps` so `remaining_steps < 2` with pending tool calls returns a
    fallback `AIMessage` prior to `GraphRecursionError`. Optional `pre_model_hook`, `post_model_hook` (routing
    `agent` through `post_model_hook` and `post_model_hook_router` before `Send` fan-out), and
    `generate_structured_response` nodes splice directly into the same `StateGraph` topology. When tools return
    `Command` objects, `_validate_tool_command` (and `_validate_tool_command_list`) enforces matching
    `tool_call_id` terminators per call while `ToolNode._combine_tool_outputs` merges `ToolMessage` updates and
    coalesces `Command(graph=Command.PARENT, goto=[Send(...)])` fan-out (**Subgraphs**).

??? info "Under the hood: Deterministic PUSH IDs and sibling write recovery on resume"
    During `step = 2`, `libs/langgraph/langgraph/pregel/_algo.py::prepare_push_task_send` derives each
    `ToolNode` task ID via `_xxhash_str(checkpoint_id_bytes, checkpoint_ns, str(step), "tools", PUSH, str(idx))`.
    Because `GraphInterrupt` aborts `step = 2` before `after_tick()` advances the `step = 1` checkpoint,
    resuming with `Command(resume=...)` recomputes identical task IDs for `(PUSH, 0)` and `(PUSH, 1)`.
    `PregelLoop._reapply_writes_to_succeeded_nodes` then restores `(PUSH, 0)`'s committed `PendingWrite` outputs
    onto `task.writes` before `apply_writes` folds both results sorted by `writes_sort_key(task_path_str(t.path))`.

    ```python
    def _reapply_writes_to_succeeded_nodes(
        self, tasks: Mapping[str, PregelExecutableTask]
    ) -> None:
        writes = (w for w in self.checkpoint_pending_writes if w[0] in tasks)
        for tid, status in read_task_statuses(writes).items():  # (1)!
            tasks[tid].writes.extend(status.output)
            self._reapplied_task_ids.add(tid)
    ```

    1. `read_task_statuses` populates `status.output` only for completed tasks, leaving `(PUSH, 1)` with empty `writes` so `PregelRunner` (`not t.writes`) re-executes only the interrupted tool.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Prebuilt Agent and End-to-End Trace — Internals](internals.md) for the symbol-to-file source map across `libs/prebuilt` and `libs/langgraph`, internal `ToolNode` injection and request structures, and the method-by-method multi-super-step execution walkthrough.
