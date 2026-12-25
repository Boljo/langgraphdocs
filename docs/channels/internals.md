# Channels — Internals

[← Channels](index.md)

The `BaseChannel` state-machine contract and concrete channel implementations span `libs/langgraph/langgraph/channels/`, `libs/langgraph/langgraph/_internal/_typing.py`, `libs/langgraph/langgraph/errors.py`, and `libs/checkpoint/langgraph/checkpoint/base/__init__.py`. Experimental storage-optimized channels (`libs/langgraph/langgraph/channels/delta.py::DeltaChannel` and `libs/langgraph/langgraph/channels/transcript.py::TranscriptChannel`) carry `Beta` wire-contract warnings coupled to **Checkpointing and Persistence** savers and remain outside the core barrier algebra.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `BaseChannel` | `libs/langgraph/langgraph/channels/base.py` | Abstract `Generic[Value, Update, Checkpoint]` base defining read, barrier-write, copy, and snapshot hooks. |
| `MISSING` | `libs/langgraph/langgraph/_internal/_typing.py` | Process-local `object()` sentinel distinguishing an uninitialized or cleared channel from `None`. |
| `EmptyChannelError` | `libs/checkpoint/langgraph/checkpoint/base/__init__.py` | Control-flow exception raised by `get()` when a channel holds no readable value (re-exported in `langgraph.errors`). |
| `InvalidUpdateError` | `libs/langgraph/langgraph/errors.py` | Exception raised by `update()` on concurrent write conflicts, multiple `Overwrite` payloads, or unknown barrier names. |
| `LastValue`, `LastValueAfterFinish` | `libs/langgraph/langgraph/channels/last_value.py` | Single-write-per-step value slot and its `finish()`-gated deferred counterpart. |
| `AnyValue` | `libs/langgraph/langgraph/channels/any_value.py` | Unchecked last-write-wins slot (`values[-1]`) that clears back to `MISSING` on empty steps. |
| `UntrackedValue` | `libs/langgraph/langgraph/channels/untracked_value.py` | In-memory value slot excluded from persistence (`checkpoint()` always returns `MISSING`). |
| `BinaryOperatorAggregate`, `_get_overwrite` | `libs/langgraph/langgraph/channels/binop.py` | Associative reducer channel folding step updates via `operator(value, update)` with single-per-step `Overwrite` bypass. |
| `EphemeralValue` | `libs/langgraph/langgraph/channels/ephemeral_value.py` | Single-step trigger slot that stores `values[-1]` (guarded by default) and clears on `update(())`. |
| `Topic` | `libs/langgraph/langgraph/channels/topic.py` | Pub-sub list channel flattening scalar or `list` updates in per-step (`accumulate=False`) or cumulative (`accumulate=True`) mode. |
| `NamedBarrierValue`, `NamedBarrierValueAfterFinish` | `libs/langgraph/langgraph/channels/named_barrier_value.py` | Fan-in rendezvous barriers accumulating `seen` names until `seen == names` before resetting on `consume()`. |

## Data Structures, Types, and Invariants

Every concrete channel subclasses `BaseChannel[Value, Update, Checkpoint]` and declares `__slots__` to constrain per-channel memory overhead during checkpoint hydration and per-task channel cloning. `Value`, `Update`, and `Checkpoint` decouple what tasks read (`get()`), what tasks emit (`update()`), and what checkpointers serialize (`checkpoint()`).

```python
class BaseChannel(Generic[Value, Update, Checkpoint], ABC):
    __slots__ = ("key", "typ")  # (1)!

    def __init__(self, typ: Any, key: str = "") -> None:
        self.typ = typ
        self.key = key

    def copy(self) -> Self:
        return self.from_checkpoint(self.checkpoint())  # (2)!

    def checkpoint(self) -> Checkpoint | Any:
        try:
            return self.get()
        except EmptyChannelError:
            return MISSING  # (3)!

    @abstractmethod
    def from_checkpoint(self, checkpoint: Checkpoint | Any) -> Self: ...
    @abstractmethod
    def get(self) -> Value: ...
    @abstractmethod
    def update(self, values: Sequence[Update]) -> bool: ...  # (4)!

    def consume(self) -> bool: return False
    def finish(self) -> bool: return False
```

1. `key` holds the channel name assigned during graph assembly (used in `InvalidUpdateError` diagnostics), while `typ` stores the declared value type descriptor.
2. Default `copy()` round-trips through `checkpoint()` and `from_checkpoint()`; subclasses with transient or mutable container state override `copy()` directly.
3. Base `checkpoint()` delegates to `get()` and converts `EmptyChannelError` into `MISSING`, signaling snapshot builders to omit the key from `channel_values`.
4. `update(values)` applies all barrier writes for the step (or `()` on untouched available channels) and returns `True` whenever a write is accepted or transient state clears, without deduplicating equal values.

| Channel Class | `__slots__` & `Checkpoint` Type | Empty-Step `update(())` | Multi-Write Policy (`len(values) > 1`) | `consume()` / `finish()` |
| :--- | :--- | :--- | :--- | :--- |
| `LastValue[V]` | `("value",)` / `V` | No-op (`False`); retains `value` | Raises `InvalidUpdateError` | No-op / No-op |
| `AnyValue[V]` | `("typ", "value")` / `V` | Clears non-empty `value` to `MISSING` (`True`) | Keeps `values[-1]` without error | No-op / No-op |
| `UntrackedValue[V]` | `("value", "guard")` / `MISSING` | No-op (`False`); retains `value` | Raises `InvalidUpdateError` if `guard=True`; else `values[-1]` | No-op / No-op |
| `BinaryOperatorAggregate[V]` | `("value", "operator", "_indexed_reducer", "_idx")` / `V` | No-op (`False`); retains `value` | Folds sequentially via `operator`; max 1 `Overwrite` | No-op / No-op |
| `EphemeralValue[V]` | `("value", "guard")` / `V` | Clears non-empty `value` to `MISSING` (`True`) | Raises `InvalidUpdateError` if `guard=True`; else `values[-1]` | No-op / No-op |
| `Topic[V]` | `("values", "accumulate")` / `list[V]` | Clears `values` if `accumulate=False` (`bool(prev)`); else `False` | Flattens 1 level of `list` items and appends all | No-op / No-op |
| `NamedBarrierValue[V]` | `("names", "seen")` / `set[V]` | No-op (`False`); retains partial `seen` set | Adds unseen items in `names`; raises on unknown item | Resets `seen = set()` when full / No-op |
| `LastValueAfterFinish[V]` | `("value", "finished")` / `tuple[V, bool]` | No-op (`False`); retains pending `value` | Keeps `values[-1]`, resets `finished = False` | Clears `value` & `finished` if finished / Sets `finished = True` when non-empty |
| `NamedBarrierValueAfterFinish[V]` | `("names", "seen", "finished")` / `tuple[set[V], bool]` | No-op (`False`); retains `seen` and `finished` | Adds unseen items in `names`; raises on unknown item | Resets `seen` & `finished` when ready / Sets `finished = True` when full |

`BinaryOperatorAggregate.update()` implements the core associative fold and `Overwrite` escape hatch in `libs/langgraph/langgraph/channels/binop.py`:

```python
def update(self, values: Sequence[Value]) -> bool:
    if not values:
        return False
    if self._idx is not None:
        return self._update_indexed(values)  # (1)!
    if self.value is MISSING:
        self.value = values[0]
        values = values[1:]
    seen_overwrite: bool = False
    for value in values:
        is_overwrite, overwrite_value = _get_overwrite(value)  # (2)!
        if is_overwrite:
            if seen_overwrite:
                msg = create_error_message(
                    message="Can receive only one Overwrite value per super-step.",
                    error_code=ErrorCode.INVALID_CONCURRENT_GRAPH_UPDATE,
                )
                raise InvalidUpdateError(msg)  # (3)!
            self.value = overwrite_value
            seen_overwrite = True
            continue
        if not seen_overwrite:
            self.value = self.operator(self.value, value)
    return True
```

1. Reducers carrying a `_langgraph_indexed_reducer` attribute activate `_IndexedMessageCache` (`self._idx`), delegating ID-keyed message merging to `_update_indexed()` (**State Schemas and Reducers**).
2. `_get_overwrite()` unpacks `Overwrite` wrappers (and wire-serialized equivalents) so an update replaces `self.value` directly instead of calling `self.operator`.
3. At most one `Overwrite` is permitted per channel per super-step; once `seen_overwrite` becomes `True`, any second `Overwrite` raises `InvalidUpdateError` and trailing normal updates in `values` are skipped.

- **Sentinel vs. `None` Separation**: All scalar value channels initialize `self.value = MISSING` (`_internal/_typing.py`), allowing `None` to be stored, read via `get()`, and persisted as a valid domain value without triggering `EmptyChannelError`.
- **Transition Return Contract**: `update()`, `consume()`, and `finish()` return `True` on active barrier transitions—any accepted write on scalar or reducer channels (even if equal to the prior value), a non-empty `Topic` batch, a new arrival in `NamedBarrierValue.seen`, a non-empty transient clear, or an active `consume()`/`finish()` flip—driving version bumps in **The Super-Step Loop**.
- **Availability Gating**: A `True` return from `update()` does not imply readability; partial `NamedBarrierValue` updates, empty-step `EphemeralValue` clears, and pre-finish `LastValueAfterFinish` writes all return `True` while `is_available()` remains `False`.
- **Untracked Persistence Exclusion**: `UntrackedValue.checkpoint()` unconditionally returns `MISSING` and `UntrackedValue.from_checkpoint()` ignores its `checkpoint` argument, ensuring live handles or unserializable objects never reach checkpointer serializers.
- **Structural Equality for Validation**: Each concrete channel implements `__eq__` over configuration parameters (`guard`, `accumulate`, `names`, or `_operators_equal` treating `<lambda>` callables as equal in `binop.py`) so graph assembly can verify shared channel definitions across nodes.

## Execution Walkthrough and Call Graph

Across each super-step, `libs/langgraph/langgraph/pregel/_algo.py` and `libs/langgraph/langgraph/pregel/_checkpoint.py` drive channel instances through isolated task reads followed by four ordered barrier transitions (`consume` -> `update(vals)` -> `update(EMPTY_SEQ)` -> `finish`) and snapshot extraction. Task scheduling and version-table bookkeeping around these calls belong to **The Super-Step Loop**.

```mermaid
sequenceDiagram
    participant LR as "_algo.py::local_read"
    participant AW as "_algo.py::apply_writes"
    participant LV as "LastValue"
    participant EV as "EphemeralValue"
    participant NB as "NamedBarrierValue"
    participant DF as "LastValueAfterFinish"
    participant CP as "_checkpoint.py::create_checkpoint"

    LR->>LV: "copy(), update(task_writes), get()"
    AW->>NB: "consume() -> reset seen"
    AW->>DF: "consume() -> clear finished value"
    AW->>LV: "update(vals) and is_available()"
    AW->>EV: "update(vals) and is_available()"
    AW->>NB: "update(vals) -> seen == names"
    AW->>DF: "update(vals) -> finished = False"
    opt Next step when untouched
        AW->>EV: "update(EMPTY_SEQ) -> value = MISSING"
        AW->>LV: "update(EMPTY_SEQ) -> False"
    end
    opt Tentative run finish
        AW->>DF: "finish() -> finished = True"
    end
    CP->>LV: "checkpoint() -> value or MISSING"
```

1. **Hydration and Fresh Local Reads** (`_checkpoint.py::channels_from_checkpoint`, `_algo.py::local_read`): Hydrates step channels from `checkpoint["channel_values"]` via `spec.from_checkpoint()`, while `local_read(..., fresh=True)` clones each channel with `copy()` and applies uncommitted task writes onto the clone before `get()`.
2. **Trigger Consumption** (`_algo.py::apply_writes`): Invokes `channel.consume()` on every non-reserved trigger channel read by executing tasks, resetting `NamedBarrierValue.seen` to `set()` and clearing completed `LastValueAfterFinish` or `NamedBarrierValueAfterFinish` slots.
3. **Grouped Write Application** (`_algo.py::apply_writes`): Aggregates task writes per channel in deterministic task-path order and calls `channel.update(vals)`, adding the channel to `updated_channels` only when both `update()` and `channel.is_available()` return `True`.
4. **Empty-Step Notification** (`_algo.py::apply_writes`): When `bump_step` holds, invokes `channel.update(EMPTY_SEQ)` on every currently available channel absent from `updated_channels`, clearing `EphemeralValue`, `AnyValue`, and `Topic(accumulate=False)` channels.
5. **Tentative-Finish Release** (`_algo.py::apply_writes`): When `bump_step` holds and `updated_channels.isdisjoint(trigger_to_nodes)`, invokes `channel.finish()` across all channels so ready `LastValueAfterFinish` and `NamedBarrierValueAfterFinish` channels flip `finished = True` and enter `updated_channels`.
6. **Snapshot Extraction** (`_checkpoint.py::create_checkpoint`): Calls `ch.checkpoint()` on versioned channels and stores the returned payload in `checkpoint["channel_values"]` only when the result is not `MISSING`.

??? info "Under the hood: Wire-safe Overwrite detection and type-default seeding in binop.py"
    `BinaryOperatorAggregate.__init__` strips `Annotated`, `Required`, and `NotRequired` wrappers via `_strip_extras()`, substitutes `list`, `set`, or `dict` for `collections.abc` collection ABCs, and calls `typ()` to seed `self.value` (falling back to `MISSING` when `typ()` raises, in which case the first `update()` assigns `values[0]` directly without calling `self.operator`). During `update()`, `_get_overwrite()` recognizes three shapes so reducer bypass survives JSON serialization boundaries that erase the `Overwrite` dataclass type.

    ```python
    def _get_overwrite(value: Any) -> tuple[bool, Any]:
        if isinstance(value, Overwrite):
            return True, value.value  # (1)!
        if isinstance(value, dict):
            if len(value) == 1 and OVERWRITE in value:
                return True, value[OVERWRITE]
            if value.get("type") == OVERWRITE and "value" in value:
                return True, value["value"]  # (2)!
        return False, None
    ```

    1. Matches in-process `Overwrite(value=...)` dataclass instances from `libs/langgraph/langgraph/types.py`.
    2. Matches both `{"__overwrite__": value}` sentinel dicts and `orjson`-serialized `{"type": "__overwrite__", "value": ...}` payloads (`OVERWRITE = "__overwrite__"`).

??? info "Under the hood: Empty-step clearing and nested list flattening in Topic"
    Like `EphemeralValue` and `AnyValue`, non-accumulating `Topic` (`accumulate=False`) clears stored items on an idle super-step and reports a transition only when previously non-empty. In `libs/langgraph/langgraph/channels/topic.py::Topic.update`, `accumulate=False` records `updated = bool(self.values)` before resetting `self.values = []` and extending `_flatten(values)`, so emptying a populated topic returns `True` even when `values` is empty. `_flatten()` expands `isinstance(value, list)` elements by exactly one nesting level (`UpdateType = V | list[V]`), and `Topic.from_checkpoint()` retains a `tuple` branch (`checkpoint[1]`) for legacy two-tuple topic snapshots.

??? info "Under the hood: Deferred finish() checkpoint tuples and in-memory copy() overrides"
    `LastValueAfterFinish` (when non-empty) and `NamedBarrierValueAfterFinish` return `(self.value, self.finished)` and `(self.seen, self.finished)` from `checkpoint()` rather than bare values, preserving whether `finish()` has already unlocked the channel if execution suspends before the next step calls `consume()`. Because `BaseChannel.copy()` delegates to `from_checkpoint(checkpoint())`, `UntrackedValue` must override `copy()` directly — otherwise `local_read(..., fresh=True)` would drop live untracked values to `MISSING` mid-step; `Topic`, `NamedBarrierValue`, and `BinaryOperatorAggregate` similarly override `copy()` to shallow-copy `values`/`seen` collections or fork `_IndexedMessageCache` in memory.

    ```python
    def consume(self) -> bool:
        if self.finished:
            self.finished = False
            self.value = MISSING
            return True  # (1)!
        return False

    def finish(self) -> bool:
        if not self.finished and self.value is not MISSING:
            self.finished = True
            return True  # (2)!
        else:
            return False
    ```

    1. Once the deferred subscriber executes, `consume()` clears both `finished` and `value` so the run can terminate on the following barrier check.
    2. `finish()` returns `True` at most once per buffered write, preventing repeated finish loops if no new `update()` resets `self.finished = False`.
