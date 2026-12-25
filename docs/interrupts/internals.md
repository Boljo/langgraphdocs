# Interrupts, Replay, and Resume — Internals

[← Interrupts, Replay, and Resume](index.md)

Static breakpoints, dynamic `interrupt()` suspension, partial-step `Command(resume=...)` recovery, and `checkpoint_id` time-travel span `libs/langgraph/langgraph/types.py`, `errors.py`, `_internal/_scratchpad.py`, and `pregel/` (`_algo.py`, `_loop.py`, `_runner.py`, `_io.py`, `_task_status.py`, `main.py`, `debug.py`). Multi-level `ReplayState` cursor management and `is_nested=True` interrupt propagation across graph hierarchies belong to **Subgraphs**.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `interrupt`, `Interrupt`, `_interrupt_id`, `_validate_resume` | `libs/langgraph/langgraph/types.py` | Indexes intra-task interrupt calls via `PregelScratchpad`, validates typed resume payloads, computes deterministic XXH3 IDs, and raises `GraphInterrupt`. |
| `GraphBubbleUp`, `GraphInterrupt`, `UnknownInterruptError`, `_mark_invalid_resume`, `is_invalid_resume` | `libs/langgraph/langgraph/errors.py` | Defines non-cancelling control-flow exceptions, strict resume mismatch diagnostics, and `ValidationError` markers for schema-rejected resume inputs. |
| `PregelScratchpad` | `libs/langgraph/langgraph/_internal/_scratchpad.py` | Stores per-task atomic `interrupt_counter`, ordered `resume` answer history, and `get_null_resume` single-value consumer closure. |
| `should_interrupt`, `_scratchpad`, `LazyAtomicCounter` | `libs/langgraph/langgraph/pregel/_algo.py` | Evaluates static breakpoint version deltas against `versions_seen[INTERRUPT]` and hydrates task `PregelScratchpad` resume lists from `PendingWrite` logs and `CONFIG_KEY_RESUME_MAP`. |
| `CONTROL_WRITES`, `TaskStatus`, `read_task_statuses` | `libs/langgraph/langgraph/pregel/_task_status.py` | Reconstructs per-task completion (`finished`) and unanswered `pending_interrupts` by partitioning `CONTROL_WRITES` from output writes. |
| `PregelRunner.commit`, `_should_stop_others`, `_panic_or_proceed` | `libs/langgraph/langgraph/pregel/_runner.py` | Lets concurrent sibling tasks finish when one raises `GraphInterrupt`, persists `INTERRUPT` and `RESUME` control writes without `NO_WRITES`, and coalesces step interrupts. |
| `map_command` | `libs/langgraph/langgraph/pregel/_io.py` | Translates top-level `Command(resume=...)` inputs into `(NULL_TASK_ID, RESUME, cmd.resume)` pending writes alongside `goto` and `update` entries. |
| `PregelLoop._first` | `libs/langgraph/langgraph/pregel/_loop.py` | Distinguishes resume from `checkpoint_id` time-travel, validates `Command(resume=...)`, strips stale `RESUME` writes on time-travel, updates `versions_seen[INTERRUPT]`, and saves `source="fork"` checkpoints. |
| `PregelLoop.tick`, `after_tick`, `_reapply_writes_to_succeeded_nodes`, `_pending_interrupts` | `libs/langgraph/langgraph/pregel/_loop.py` | Restores `status.output` into `task.writes` for finished siblings, enumerates unanswered `Interrupt.id`s, enforces `interrupt_before` / `interrupt_after` gates, and clears `CONFIG_KEY_RESUMING`. |
| `PregelLoop._suppress_interrupt` | `libs/langgraph/langgraph/pregel/_loop.py` | Flushes `durability="exit"` checkpoints on loop exit, emits post-sibling `values` or static-breakpoint `updates` chunks, and suppresses `GraphInterrupt` at the root boundary. |
| `Pregel.stream`, `Pregel.get_state`, `Pregel._prepare_state_snapshot` | `libs/langgraph/langgraph/pregel/main.py` | Filters out reapplied tasks (`not t.writes`) before `PregelRunner.tick` and resolves `live=True` vs. historical `StateSnapshot` views. |
| `tasks_w_writes` | `libs/langgraph/langgraph/pregel/debug.py` | Populates `PregelTask.interrupts` from `status.pending_interrupts` when `live=True` or `status.interrupts` when `live=False`. |

## Data Structures, Types, and Invariants

Dynamic suspension coordinates the task-local `PregelScratchpad` (**The Super-Step Loop**) with the checkpointer's per-step `PendingWrite` log (**Checkpointing and Persistence**).

```python
# libs/langgraph/langgraph/types.py
def _interrupt_id(ns: str, answered: int) -> str:
    return xxh3_128_hexdigest(
        (f"{ns}{NS_SEP}{answered}" if answered else ns).encode()
    )  # (1)!


def interrupt(value: Any, *, response_schema: dict[str, Any] | type | None = None) -> Any:
    # ... resolve conf = get_config()["configurable"] and optional TypeAdapter
    scratchpad = conf[CONFIG_KEY_SCRATCHPAD]
    idx = scratchpad.interrupt_counter()  # (2)!
    if scratchpad.resume and idx < len(scratchpad.resume):
        validated = _validate_resume(adapter, scratchpad.resume[idx]) if adapter else scratchpad.resume[idx]
        # ... persist [(RESUME, scratchpad.resume[: idx + 1])] via CONFIG_KEY_SEND
        return validated
    v = scratchpad.get_null_resume(True)  # (3)!
    if v is not None:
        validated = _validate_resume(adapter, v) if adapter else v
        scratchpad.resume.append(v)
        # ... persist [(RESUME, scratchpad.resume)] via CONFIG_KEY_SEND
        return validated
    raise GraphInterrupt((Interrupt(  # (4)!
        value=value, id=_interrupt_id(conf[CONFIG_KEY_CHECKPOINT_NS], len(scratchpad.resume)),
        response_schema=adapter.json_schema() if adapter else response_schema,
    ),))
```

1. Hashes `checkpoint_ns` (e.g., `node:task_id`) with `len(scratchpad.resume)` (`NS_SEP = "|"`), omitting the suffix at `0` to match legacy single-interrupt hashes.
2. Increments the task's `LazyAtomicCounter` (`0, 1, ...`) to index `scratchpad.resume` during re-execution and records `(RESUME, ...)` via `conf[CONFIG_KEY_SEND]`.
3. Consumes an unkeyed `(NULL_TASK_ID, RESUME, val)` write once when `scratchpad.resume` has not yet reached `idx`, appending `v` to the task's resume list.
4. Raises `GraphInterrupt` with the surfaced `Interrupt` payload and JSON Schema when no resume answer is available.

During partial-step recovery, `pregel/_task_status.py` separates `CONTROL_WRITES` from task outputs, while `pregel/_algo.py` gates static breakpoints:

```python
# libs/langgraph/langgraph/pregel/_task_status.py
CONTROL_WRITES = frozenset((ERROR, ERROR_SOURCE_NODE, INTERRUPT, RESUME))  # (1)!


@dataclass(frozen=True, slots=True)
class TaskStatus:
    output: tuple[tuple[str, Any], ...] = ()
    interrupts: tuple[Interrupt, ...] = ()
    error: BaseException | None = None

    @property
    def finished(self) -> bool:
        return bool(self.output)  # (2)!

    @property
    def pending_interrupts(self) -> tuple[Interrupt, ...]:
        return () if self.finished else self.interrupts  # (3)!
```

1. Partitions task control markers (`__error__`, `__error_source_node__`, `__interrupt__`, `__resume__`) from channel updates, `RETURN`, and `NO_WRITES`.
2. Marks a task finished solely when non-control output exists; `PregelRunner.commit` appends `(NO_WRITES, None)` for completed tasks with zero channel writes.
3. Treats recorded `Interrupt` items as pending only while `finished` is `False`, because a `RESUME` write may answer prompt `0` while prompt `1` remains open.

```python
# libs/langgraph/langgraph/pregel/_algo.py
def should_interrupt(
    checkpoint: Checkpoint,
    interrupt_nodes: All | Sequence[str],
    tasks: Iterable[PregelExecutableTask],
) -> list[PregelExecutableTask]:
    version_type = type(next(iter(checkpoint["channel_versions"].values()), None))
    null_version = version_type()
    seen = checkpoint["versions_seen"].get(INTERRUPT, {})  # (1)!
    any_updates_since_prev_interrupt = any(
        version > seen.get(chan, null_version)
        for chan, version in checkpoint["channel_versions"].items()
    )
    return (
        [
            task for task in tasks
            if ((not task.config or TAG_HIDDEN not in task.config.get("tags", EMPTY_SEQ))
                if interrupt_nodes == "*" else task.name in interrupt_nodes)  # (2)!
        ]
        if any_updates_since_prev_interrupt
        else []
    )
```

1. Compares current `channel_versions` against the `INTERRUPT` watermark in `versions_seen` to detect state mutations since the last static pause.
2. Filters tasks against `interrupt_before` or `interrupt_after` targets while ignoring `TAG_HIDDEN` tasks when `interrupt_nodes == "*"`.

Four invariants govern suspension and partial-step recovery:

- **Answer-Slot Interrupt Addressing**: `_interrupt_id` hashes `len(scratchpad.resume)` with a `|<int>` suffix disjoint from `:task_id` namespace segments. Replaying a consumed `interrupt_id` after a task advances to its next prompt fails strict matching.
- **Function-Entry Re-Execution**: Resuming a dynamic `interrupt()` re-runs the node callable from line 1 while `interrupt_counter()` replays `scratchpad.resume` answers in order; any side effects placed before `interrupt()` execute again.
- **Static Breakpoint Advancement**: Passing `None` or `Command` after a static pause causes `PregelLoop._first` to copy `checkpoint["channel_versions"]` into `versions_seen[INTERRUPT]` so the next `tick` clears `should_interrupt`.
- **Non-Cancelling Sibling Isolation**: Because `GraphInterrupt` subclasses `GraphBubbleUp`, `_runner.py::_should_stop_others` lets sibling tasks finish and commit output writes before `_panic_or_proceed` raises the combined `GraphInterrupt`.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant L as "Pregel / PregelLoop"
    participant A as "_algo.py"
    participant TS as "_task_status.py"
    participant R as "PregelRunner"
    participant I as "types.py::interrupt"
    participant S as "BaseCheckpointSaver"

    L->>A: "prepare_next_tasks() -> Task A, Task B"
    R->>S: "commit(Task A, None) -> put_writes()"
    R->>I: "Task B calls interrupt(value)"
    I-->>R: "raise GraphInterrupt((Interrupt(id),))"
    R->>S: "commit(Task B, exc) -> put_writes()"
    R-->>L: "_panic_or_proceed() -> GraphInterrupt"
    L->>L: "_first() processes self.input Command"
    L->>A: "prepare_next_tasks() -> _scratchpad()"
    L->>TS: "read_task_statuses(pending_writes)"
    TS-->>L: "TaskStatus(Task A: finished)"
    L->>R: "tick([Task B]) (skip Task A)"
    R->>I: "re-run Task B -> replay resume value"
```

1. **`_scratchpad`** (`libs/langgraph/langgraph/pregel/_algo.py`): During `prepare_single_task`, loads `(NULL_TASK_ID, RESUME, val)` and `(task_id, RESUME, [...])` writes from `pending_writes`, appends `resume_map[next_id]` when `CONFIG_KEY_RESUME_MAP` matches `_interrupt_id(task_checkpoint_ns, len(task_resume_write))`, and binds `PregelScratchpad` to `CONFIG_KEY_SCRATCHPAD`.
2. **`interrupt` & `PregelRunner.commit`** (`libs/langgraph/langgraph/types.py`, `pregel/_runner.py`): On an unanswered `interrupt()`, `commit` saves `[(INTERRUPT, exception.args[0])]` plus prior `(RESUME, ...)` writes without `NO_WRITES`, while sibling tasks finish and commit outputs before `_panic_or_proceed` aggregates all `GraphInterrupt` payloads.
3. **`PregelLoop._suppress_interrupt`** (`libs/langgraph/langgraph/pregel/_loop.py`): Flushes `durability == "exit"` state on unwind; at the root graph (`not self.is_nested`), emits a post-sibling `"values"` chunk (or a static-breakpoint `{INTERRUPT: ()}` `"updates"` chunk), sets `self.output`, and returns `True` to suppress `GraphInterrupt`.
4. **`PregelLoop._first` & `map_command`** (`pregel/_loop.py`, `pregel/_io.py`): On `Command(resume=...)` (**Send and Command**), stores an XXH3-keyed `{interrupt_id: value}` dict in `CONFIG_KEY_RESUME_MAP` or emits `(NULL_TASK_ID, RESUME, value)` for a single unmapped value. Multiple `_pending_interrupts()` with an unmapped value raise `UnknownInterruptError(reason="ambiguous")` under `CONFIG_KEY_STRICT_RESUME` (or `RuntimeError`), and strict mode rejects `"empty_map"` or `"not_pending"` maps.
5. **`PregelLoop.tick` & `_reapply_writes_to_succeeded_nodes`** (`pregel/_loop.py`, `pregel/main.py`): Against the unchanged `checkpoint["id"]`, `prepare_next_tasks` reproduces identical task IDs and `_reapply_writes_to_succeeded_nodes` copies `status.output` from `read_task_statuses` into `tasks[tid].writes` for finished siblings, so `pregel/main.py` (`not t.writes`) dispatches only unfinished tasks to `PregelRunner.tick`.
6. **`interrupt` & `PregelLoop.after_tick`** (`types.py`, `pregel/_loop.py`): The resumed node re-executes from function top, returning validated answers from `scratchpad.resume` (or `get_null_resume(True)`) in counter order. Once finished, `after_tick` calls `apply_writes` across reapplied and new writes, clears `checkpoint_pending_writes`, and saves the next `source="loop"` checkpoint.
7. **`PregelLoop._first` (replay & fork path)** (`pregel/_loop.py`): Addressing a historical `checkpoint_id` without resuming (`is_time_traveling`) or a superseded checkpoint (`_addressed_checkpoint_superseded`) sets `self.is_replaying = True`, disabling `_reapplies_pending_writes` on the first tick. When `is_time_traveling` is `True`, `_first` strips `RESUME` writes from `checkpoint_pending_writes`, and when resuming onto a new branch (`forks`), strips stale `INTERRUPT` writes and saves a `source="fork"` checkpoint.

??? info "Under the hood: Negative WRITES_IDX_MAP control slots vs. completion markers"
    Negative control-write slots in `WRITES_IDX_MAP` (`INTERRUPT: -3`, `RESUME: -4`; see **Checkpointing and Persistence**) let a task overwrite pending control markers in place across resumes. When a resumed task answers one prompt and pauses at a second `interrupt()`, `PregelLoop.put_writes` replaces that task's prior control entries with the new `INTERRUPT` and extended `RESUME` list while keeping output writes empty.

    ```python
    # libs/langgraph/langgraph/pregel/_runner.py (inside PregelRunner.commit)
    if isinstance(exception, GraphInterrupt):
        if exception.args[0]:
            writes = [(INTERRUPT, exception.args[0])]  # (1)!
            if resumes := [w for w in task.writes if w[0] == RESUME]:
                writes.extend(resumes)
            self.put_writes()(task.id, writes)
    # ... on normal completion (exception is None):
    if all(chan in CONTROL_WRITES for chan, _ in task.writes):
        task.writes.append((NO_WRITES, None))  # (2)!
    self.put_writes()(task.id, task.writes)
    ```

    1. Records only `INTERRUPT` and accumulated `RESUME` control writes, keeping `TaskStatus.output` empty (`finished == False`).
    2. Appends `(NO_WRITES, None)` when a completed node wrote zero state channels so `read_task_statuses` marks it `finished == True` on subsequent resumes.

??? info "Under the hood: Typed response_schema validation and is_invalid_resume"
    Passing a raw JSON Schema `dict` to `interrupt(value, response_schema=...)` surfaces the schema on `Interrupt.response_schema` without runtime validation, whereas passing a Python class, `TypedDict`, Pydantic model, or `dataclass` constructs a `pydantic.TypeAdapter`. Before recording any `(RESUME, ...)` task write, `types.py::_validate_resume` validates the incoming answer and tags failures so `_runner.py::_should_stop_others` lets concurrently answered sibling tasks finish committing before raising.

    ```python
    # libs/langgraph/langgraph/types.py & libs/langgraph/langgraph/errors.py
    _INVALID_RESUME = "_langgraph_invalid_resume"

    def _validate_resume(adapter: TypeAdapter[Any], value: Any) -> Any:
        try:
            return adapter.validate_python(value)
        except ValidationError as exc:
            _mark_invalid_resume(exc)  # (1)!
            raise

    def is_invalid_resume(error: BaseException) -> bool:
        return getattr(error, _INVALID_RESUME, False) is True  # (2)!
    ```

    1. Sets `_langgraph_invalid_resume = True` on the `ValidationError` before `CONFIG_KEY_SEND` records any `(RESUME, ...)` task write.
    2. Enables `_runner.py::_should_stop_others` to distinguish rejected resume payloads from fatal task exceptions so sibling tasks finish committing.

??? info "Under the hood: Live vs. historical StateSnapshot.interrupts resolution"
    Following the `live=True` (`CONFIG_KEY_CHECKPOINT_ID not in config["configurable"]`) vs. `live=False` hydration rules in **Checkpointing and Persistence**, `libs/langgraph/langgraph/pregel/main.py::Pregel._prepare_state_snapshot` delegates task interrupt projection to `libs/langgraph/langgraph/pregel/debug.py::tasks_w_writes`. Under `live=True` (latest `get_state`), `_prepare_state_snapshot` reapplies `status.output` to finished tasks and `tasks_w_writes` populates `StateSnapshot.interrupts` exclusively from `status.pending_interrupts`. Under `live=False` (explicit `checkpoint_id` lookups and `get_state_history`), `tasks_w_writes` selects `status.interrupts` across every task in that step, preserving interrupts that were answered later within the same super-step.
