# Interrupts, Replay, and Resume

`Pregel` suspends execution at super-step boundaries via static breakpoints or mid-node via dynamic `interrupt()` calls raising `GraphBubbleUp` exceptions (`libs/langgraph/langgraph/types.py`, `libs/langgraph/langgraph/pregel/_loop.py`). Because Python stack frames cannot be checkpointed, resuming via `Command(resume=...)` re-executes interrupted nodes from function entry while replaying per-task `PregelScratchpad` resume slots and reapplying completed sibling writes. Supplying an explicit `checkpoint_id` replays and forks execution from historical state.

## Conceptual Model

Within a super-step, `GraphInterrupt` halts an individual task without aborting concurrent siblings, persisting both completed sibling outputs and pending `INTERRUPT` markers as `PendingWrite` records on the active checkpoint. Upon resumption, `PregelLoop` restores completed sibling outputs in memory, re-runs only unfinished tasks from the top of their functions, and commits the unified super-step transition.

```mermaid
flowchart TD
    Step["Super-Step Tick (Checkpoint N)"] --> Sib["Task A: Succeeds (output saved)"]
    Step --> Int["Task B: interrupt() -> GraphInterrupt"]
    Sib --> Log["PendingWrite Log (output + INTERRUPT)"]
    Int --> Log
    Log --> Res["Command(resume=...)"]
    Res --> Reap["Reapply Task A output (skip run)"]
    Res --> Rerun["Re-execute Task B with scratchpad"]
    Reap --> Next["apply_writes() to Checkpoint N+1"]
    Rerun --> Next
    Step -.-> Fork["checkpoint_id Replay (source=fork)"]
```

## Core Mechanism

Static breakpoints (`interrupt_before`, `interrupt_after`) pause `PregelLoop` when `should_interrupt()` (`libs/langgraph/langgraph/pregel/_algo.py`) sees a matching task and any channel version above `checkpoint["versions_seen"][INTERRUPT]`; passing `None` or `Command` advances that watermark. Dynamic suspension invokes `interrupt(value, response_schema=...)` inside node code, requiring an active **Checkpointing and Persistence** saver to persist pending writes across runs. Because a resumed node re-executes from its first statement, any non-idempotent side effects placed before `interrupt()` execute again unless isolated in an upstream node.

When **Send and Command** dispatches `Command(resume=...)` into a paused thread, `interrupt()` matches answers in call order through the task's `PregelScratchpad` (`libs/langgraph/langgraph/_internal/_scratchpad.py`) before raising `GraphInterrupt` on the first unanswered call, which `PregelLoop._suppress_interrupt` catches at the root graph boundary.

```python
# libs/langgraph/langgraph/types.py
def interrupt(value: Any, *, response_schema: dict[str, Any] | type | None = None) -> Any:
    # ...
    conf = get_config()["configurable"]
    scratchpad = conf[CONFIG_KEY_SCRATCHPAD]
    idx = scratchpad.interrupt_counter()  # (1)!
    if scratchpad.resume:
        if idx < len(scratchpad.resume):
            v = scratchpad.resume[idx]
            validated = _validate_resume(adapter, v) if adapter else v
            # ... record [(RESUME, scratchpad.resume[: idx + 1])] via CONFIG_KEY_SEND
            return validated
    v = scratchpad.get_null_resume(True)  # (2)!
    if v is not None:
        validated = _validate_resume(adapter, v) if adapter else v
        scratchpad.resume.append(v)
        # ... record [(RESUME, scratchpad.resume)] via CONFIG_KEY_SEND
        return validated
    raise GraphInterrupt(  # (3)!
        (Interrupt(
            value=value, id=_interrupt_id(conf[CONFIG_KEY_CHECKPOINT_NS], len(scratchpad.resume)),
            response_schema=adapter.json_schema() if adapter else response_schema,
        ),)
    )
```

1. Increments the per-task zero-based atomic counter (`LazyAtomicCounter`) and returns cached answers from `scratchpad.resume[idx]` during node re-execution.
2. Consumes an unmapped single resume value from `(NULL_TASK_ID, RESUME, val)`, validates it against `response_schema`, and appends it to the task's `RESUME` write list.
3. Halts the task with a deterministic `xxh3_128_hexdigest` `Interrupt.id` derived from `checkpoint_ns` and the count of already-answered interrupts (`len(scratchpad.resume)`).

| Mechanism | Backing Symbol | Runtime Semantics |
| :--- | :--- | :--- |
| `interrupt_before` | `_algo.py::should_interrupt` | Raises empty `GraphInterrupt` in `PregelLoop.tick()` before running tasks when a scheduled task matches and any channel version exceeds `versions_seen[INTERRUPT]`. |
| `interrupt_after` | `_algo.py::should_interrupt` | Raises empty `GraphInterrupt` in `PregelLoop.after_tick()` after saving the step checkpoint when a completed task matches. |
| Dynamic `interrupt()` | `types.py::interrupt` | Reads `PregelScratchpad` resume slots by call index or raises `GraphInterrupt` carrying an `Interrupt` payload and `_interrupt_id`. |
| Breakpoint continuation | `_loop.py::PregelLoop._first` | Passing `None` or `Command` input stamps `versions_seen[INTERRUPT]` with current `channel_versions` so the next tick passes `should_interrupt()`. |
| Value resumption | `types.py::Command` | Supplies a single `RESUME` write via `_io.py::map_command` or an `{interrupt_id: value}` dict via `CONFIG_KEY_RESUME_MAP`. |
| Time-travel replay | `CONFIG_KEY_CHECKPOINT_ID` | Loads a historical checkpoint with `is_replaying=True`, strips stale `RESUME` writes, and branches onto a `source="fork"` checkpoint. |

## Under the Hood

??? info "Under the hood: Scratchpad counter indexing and deterministic interrupt IDs"
    During task preparation in **The Super-Step Loop**, `libs/langgraph/langgraph/pregel/_algo.py::_scratchpad` hydrates each task's `PregelScratchpad` with prior `(task_id, RESUME, ...)` writes and looks up `_interrupt_id(task_checkpoint_ns, len(task_resume_write))` in `CONFIG_KEY_RESUME_MAP`. For typed `response_schema` targets (Pydantic model, `TypedDict`, or dataclass), `_validate_resume()` runs `TypeAdapter.validate_python()` before `CONFIG_KEY_SEND` records a `RESUME` write. Rejected inputs raise a `ValidationError` tagged via `libs/langgraph/langgraph/errors.py::_mark_invalid_resume` (`is_invalid_resume(err) == True`), leaving the interrupt pending.

    ```python
    # libs/langgraph/langgraph/_internal/_scratchpad.py & types.py
    @dataclasses.dataclass(**_DC_KWARGS)
    class PregelScratchpad:
        step: int
        stop: int
        call_counter: Callable[[], int]
        interrupt_counter: Callable[[], int]  # (1)!
        get_null_resume: Callable[[bool], Any]
        resume: list[Any]
        subgraph_counter: Callable[[], int]

    def _interrupt_id(ns: str, answered: int) -> str:  # (2)!
        return xxh3_128_hexdigest((f"{ns}{NS_SEP}{answered}" if answered else ns).encode())
    ```

    1. `LazyAtomicCounter` yields zero-based indices matching sequential `interrupt()` calls against `scratchpad.resume` when the node re-executes from function entry.
    2. Slot `0` hashes bare `task_checkpoint_ns`, whereas subsequent interrupts hash `f"{ns}|{answered}"` so multiple questions in one task receive distinct deterministic IDs.

??? info "Under the hood: Partial-step sibling recovery via _reapply_writes_to_succeeded_nodes"
    Because `GraphInterrupt` inherits from `GraphBubbleUp` (`libs/langgraph/langgraph/errors.py`), `_runner.py::_should_stop_others` allows concurrent sibling tasks in the super-step to run to completion. `PregelRunner.commit` (`libs/langgraph/langgraph/pregel/_runner.py`) records only `CONTROL_WRITES` (`INTERRUPT` and `RESUME`) for interrupted tasks while ensuring finished tasks record at least one output write (appending `NO_WRITES` when empty).

    ```python
    # libs/langgraph/langgraph/pregel/_loop.py
    def _reapply_writes_to_succeeded_nodes(
        self, tasks: Mapping[str, PregelExecutableTask]
    ) -> None:
        writes = (w for w in self.checkpoint_pending_writes if w[0] in tasks)
        for tid, status in read_task_statuses(writes).items():  # (1)!
            tasks[tid].writes.extend(status.output)  # (2)!
            self._reapplied_task_ids.add(tid)
    ```

    1. `libs/langgraph/langgraph/pregel/_task_status.py::read_task_statuses` classifies a task as finished if and only if it recorded non-control output writes.
    2. Restoring non-empty `status.output` populates `task.writes` on finished siblings, so `libs/langgraph/langgraph/pregel/main.py` (`[t for t in loop.tasks.values() if not t.writes]`) dispatches only unfinished tasks to `PregelRunner.tick`.

??? info "Under the hood: Resume map validation and checkpoint_id time-travel forks"
    In `libs/langgraph/langgraph/pregel/_loop.py::PregelLoop._first`, a dict `Command(resume=...)` whose keys are 32-character `xxh3_128_hexdigest` strings is installed under `CONFIG_KEY_RESUME_MAP`; a non-map value with multiple `_pending_interrupts()` raises `RuntimeError` (or `UnknownInterruptError(reason="ambiguous")` when `CONFIG_KEY_STRICT_RESUME` is enabled). Under strict resume mode, empty maps and non-pending IDs likewise raise `UnknownInterruptError` (`"empty_map"` or `"not_pending"`) before any writes are saved.

    When `config["configurable"]["checkpoint_id"]` addresses a checkpoint without resuming an active interrupt (`is_time_traveling = True`), `_first()` sets `self.is_replaying = True` and strips `RESUME` writes from `checkpoint_pending_writes` so `interrupt()` calls fire fresh. If that historical run also resumes (`None` or non-resume `Command`) from a checkpoint not already at head with `source` `"update"` or `"fork"`, `_first()` strips stale `INTERRUPT` writes, saves a `source="fork"` checkpoint, and keeps `_reapplies_pending_writes` `False` for the first tick.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Interrupts, Replay, and Resume — Internals](internals.md) for the symbol-to-file source map, `Interrupt` and `TaskStatus` data structures and invariants, and the method-level suspension and resumption call trace.
