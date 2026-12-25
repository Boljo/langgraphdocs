# Channels

Within the Bulk Synchronous Parallel (BSP) runtime (**Architecture Overview**), actors never share mutable memory; all state and control signals reside in `BaseChannel` instances under `libs/langgraph/langgraph/channels/`. Each channel acts as an isolated state machine that exposes committed values during task execution and mutates only at super-step barriers. Concrete subclasses encode conflict guards, associative reducers, transient triggers, and join barriers.

## Conceptual Model

A `BaseChannel` separates mid-step reads from barrier mutations using an internal `MISSING` sentinel (`libs/langgraph/langgraph/_internal/_typing.py`) to distinguish empty channels from stored `None` values. During a super-step, actors read committed state via `get()` or isolated `copy()` clones while `Pregel` drives state transitions exclusively through `consume()`, `update()`, and `finish()` hooks at step boundaries.

```mermaid
flowchart LR
    Empty["Empty (value = MISSING)"] -->|"update(values)"| Ready["Available (is_available)"]
    Ready -->|"get() / copy()"| Task["Mid-Step Actor Read"]
    Ready -->|"consume()"| Consumed["Consumed / Reset"]
    Ready -->|"update(()) clears transient"| Empty
    Ready -->|"conflicting update()"| Conflict["InvalidUpdateError"]
    Deferred["Buffered AfterFinish"] -->|"finish()"| Ready
    Ready -->|"checkpoint()"| Snap["Checkpoint Payload"]
```

## Core Mechanism

`BaseChannel[Value, Update, Checkpoint]` (`libs/langgraph/langgraph/channels/base.py`) parameterizes three potentially distinct types: the read snapshot (`ValueType`), the per-write payload (`UpdateType`), and the serialized representation (`Checkpoint`). Every barrier mutation method (`update`, `consume`, `finish`) returns a `bool` indicating whether channel state changed, and invalid concurrent writes raise `InvalidUpdateError`.

```python
class BaseChannel(Generic[Value, Update, Checkpoint], ABC):
    __slots__ = ("key", "typ")

    def copy(self) -> Self:
        return self.from_checkpoint(self.checkpoint())  # (1)!

    def checkpoint(self) -> Checkpoint | Any:
        try:
            return self.get()
        except EmptyChannelError:
            return MISSING

    @abstractmethod
    def from_checkpoint(self, checkpoint: Checkpoint | Any) -> Self: ...
    @abstractmethod
    def get(self) -> Value: ...  # (2)!
    @abstractmethod
    def update(self, values: Sequence[Update]) -> bool: ...  # (3)!

    def consume(self) -> bool:
        return False

    def finish(self) -> bool:  # (4)!
        return False
```

1. `copy()` defaults to `from_checkpoint(checkpoint())` for isolated mid-step channel cloning; subclasses with mutable or transient state override `copy()` directly.
2. `get()` returns the committed value or raises `EmptyChannelError` (`libs/langgraph/langgraph/errors.py`), which `is_available()` tests without leaking `MISSING` to tasks.
3. At each super-step barrier, `Pregel` passes grouped writes to `update(values)`—and `()` to untouched available channels—advancing versions only when `update()` returns `True`.
4. `consume()` fires after subscribed tasks run so one-shot barriers reset, while `finish()` fires at tentative run end so `*AfterFinish` channels unlock deferred values.

Concrete subclasses in `libs/langgraph/langgraph/channels/` partition into three barrier algebras: single-value storage, associative reducer folds, and control or synchronization primitives. Beyond these core runtime channels, `DeltaChannel` (`channels/delta.py`) and `TranscriptChannel` (`channels/transcript.py`) exist as `Beta` storage-optimized reducer channels whose **Checkpointing and Persistence** history contracts remain unstable.

| Channel Class | Algebra Group | Multi-Write & Empty-Step `update()` | Lifecycle & Persistence Semantics |
| :--- | :--- | :--- | :--- |
| `LastValue` | Single-value | Raises `InvalidUpdateError` if `len(values) != 1`; `update(())` retains value | Persists latest value across steps until overwritten |
| `AnyValue` | Single-value | Accepts multiple writes (`values[-1]` wins); `update(())` clears to `MISSING` | Holds last-write-wins value for one subsequent step |
| `UntrackedValue` | Transient memory | Enforces single write when `guard=True`; `update(())` retains value | In-memory only; `checkpoint()` always returns `MISSING` |
| `BinaryOperatorAggregate` | Associative fold | Folds `operator(value, item)` sequentially; `update(())` retains aggregate | Seeds from `typ()` when instantiable; supports `Overwrite` bypass |
| `EphemeralValue` | Control trigger | Enforces single write when `guard=True`; `update(())` clears to `MISSING` | Fires strictly on the immediately following super-step |
| `Topic` | Pub-sub queue | Flattens scalars and `list` batches; clears each step if `accumulate=False` | Exposes `Sequence[Value]` when non-empty; retains items if `accumulate=True` |
| `NamedBarrierValue` | Join barrier | Adds arrivals from `names` to `seen`; rejects unknown names | Available when `seen == names`; clears `seen` on `consume()` |
| `LastValueAfterFinish` | Deferred value | Stores `values[-1]` and resets `finished = False` | Unavailable until `finish()` sets `finished = True`; clears on `consume()` |
| `NamedBarrierValueAfterFinish` | Deferred join | Tracks `seen` arrivals against `names` | Requires both `seen == names` and `finish()`; resets on `consume()` |

## Under the Hood

??? info "Under the hood: Single-writer guards and empty-step clearing"
    `libs/langgraph/langgraph/channels/last_value.py::LastValue.update` unconditionally raises `InvalidUpdateError` (`ErrorCode.INVALID_CONCURRENT_GRAPH_UPDATE`) whenever `len(values) != 1` in a non-empty step, catching unannotated parallel writes to the same key. By contrast, `ephemeral_value.py::EphemeralValue` and `untracked_value.py::UntrackedValue` accept a `guard: bool = True` flag so synthetic routing triggers (`guard=False`) can absorb concurrent fan-in writes without conflict. While `LastValue` and `UntrackedValue` return `False` on `update(())`, both `EphemeralValue` and `any_value.py::AnyValue` clear a non-empty `self.value` to `MISSING` and return `True` on `update(())`.

    ```python
    def update(self, values: Sequence[Value]) -> bool:
        if len(values) == 0:
            if self.value is not MISSING:
                self.value = MISSING  # (1)!
                return True
            else:
                return False
        if len(values) != 1 and self.guard:
            raise InvalidUpdateError(...)  # (2)!
        self.value = values[-1]
        return True
    ```

    1. An empty-step `update(())` clears any previously stored trigger value to `MISSING` and reports a state transition (`True`).
    2. Setting `guard=False` disables the single-writer check and retains `values[-1]` when multiple upstream branches converge.

??? info "Under the hood: BinaryOperatorAggregate seeding and Overwrite bypass"
    `libs/langgraph/langgraph/channels/binop.py::BinaryOperatorAggregate.__init__` strips `Annotated`, `Required`, and `NotRequired` wrappers via `_strip_extras`, maps `collections.abc` sequence, set, and mapping ABCs (including mutable variants) to `list`, `set`, and `dict`, and initializes `self.value = typ()` (falling back to `MISSING` if `typ` cannot be zero-arg instantiated). During `update()`, `binop.py::_get_overwrite` detects `Overwrite` instances as well as serialized `{"__overwrite__": ...}` and `{"type": "__overwrite__", "value": ...}` dicts to replace `self.value` directly without calling `self.operator`. Reducers carrying `_langgraph_indexed_reducer` route through `_IndexedMessageCache` (**State Schemas and Reducers**).

    ```python
        if self.value is MISSING:
            self.value = values[0]  # (1)!
            values = values[1:]
        seen_overwrite: bool = False
        for value in values:
            is_overwrite, overwrite_value = _get_overwrite(value)
            if is_overwrite:  # (2)!
                # ... raises InvalidUpdateError if seen_overwrite is True ...
                self.value = overwrite_value
                seen_overwrite = True
                continue
            if not seen_overwrite:
                self.value = self.operator(self.value, value)
        return True
    ```

    1. Non-instantiable types start at `MISSING`, seeding `self.value` from the first update before folding remaining items.
    2. An `Overwrite` replaces the aggregate outright and suppresses later non-overwrite folds in the same super-step, while two overwrites in one step raise `InvalidUpdateError`.

??? info "Under the hood: Barrier joins and two-phase finish() gating"
    `libs/langgraph/langgraph/channels/named_barrier_value.py::NamedBarrierValue` tracks upstream arrivals in `self.seen: set[Value]`, raising `InvalidUpdateError` if an unexpected name arrives and keeping `is_available()` false until `self.seen == self.names`. Once satisfied, `is_available()` turns `True` to trigger downstream subscribers (`get()` returns `None`), and `consume()` resets `self.seen = set()` so cyclic loops require a fresh full cohort of arrivals. `last_value.py::LastValueAfterFinish` and `named_barrier_value.py::NamedBarrierValueAfterFinish` add a `self.finished: bool` latch that remains `False` across active steps until `Pregel` calls `finish()`, deferring downstream execution until all upstream branches settle and clearing state on `consume()`.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Channels — Internals](internals.md) for the symbol-to-file source map across `libs/langgraph/langgraph/channels/`, internal slot layouts and checkpoint payload invariants, and the step-by-step barrier execution trace.
