# State Schemas and Reducers

`StateGraph` lowers declarative Python state schemas (`TypedDict`, Pydantic `BaseModel`,
`dataclass`, or a single root type) into **Channels** and per-node input mappers before
super-step execution begins. Field annotations determine whether keys allocate `LastValue`
or `BinaryOperatorAggregate` channels, bind explicit `BaseChannel` instances, or compute
dynamic `ManagedValue` views from `PregelScratchpad`. Primary lowering logic resides in
`libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/graph/message.py`,
and `libs/langgraph/langgraph/managed/`.

## Conceptual Model

`StateGraph._add_schema()` inspects type annotations across graph and node schemas,
compiling every declared field into one shared channel and managed-value registry. During
**The Super-Step Loop**, `PregelNode` tasks read projected keys through an optional schema
coercion mapper (`_pick_mapper`) and emit `(key, value)` update tuples back into the
channel barrier.

```mermaid
flowchart TD
    S["Schema Type (TypedDict / BaseModel)"] --> GC["_get_channels(schema)"]
    GC -->|"ManagedValue subclass"| MV["ManagedValueSpec (self.managed)"]
    GC -->|"BaseChannel metadata"| CH["Explicit BaseChannel"]
    GC -->|"2-arg callable reducer"| BO["BinaryOperatorAggregate(typ, op)"]
    GC -->|"Fallback / unannotated"| LV["LastValue(annotation)"]
    MV --> MP["_pick_mapper -> PregelNode.mapper"]
    CH --> MP
    BO --> MP
    LV --> MP
    MP --> UP["_get_updates -> (key, val) writes"]
```

## Core Mechanism

At construction, `StateGraph.__init__()` registers `state_schema`, `input_schema`, and
`output_schema` via `_add_schema()`, while `context_schema` remains separate to type the
immutable `Runtime[ContextT].context` envelope (**Architecture Overview**).
Schemas with `__annotations__` lower each field through `_get_channels()` and
`_get_channel()`, whereas unannotated types collapse to a single `ROOT` (`"__root__"`)
channel with `allow_managed=False`. Node-level `input_schema` declarations added via
`add_node()` merge into the same `self.channels` and `self.managed` registries before
**Graph to Pregel Compilation** wires `PregelNode` pipelines.

Because `Pregel` stores channel state as flat key-value entries,
`CompiledStateGraph.attach_node()` resolves each node's input projection via
`_pick_mapper(input_channels, input_schema)`. `TypedDict` and single-key `ROOT` schemas
set `mapper=None`, whereas Pydantic `BaseModel` and `dataclass` schemas bind
`partial(_coerce_state, schema)` to hydrate typed instances on read. On node exit,
`_get_updates()` extracts model or dataclass attributes into `(key, value)` writes via
`get_update_as_tuples()` (`libs/langgraph/langgraph/_internal/_fields.py`).

```python
def _get_channel(
    name: str, annotation: Any, *, allow_managed: bool = True
) -> BaseChannel | ManagedValueSpec:
    if hasattr(annotation, "__origin__") and annotation.__origin__ in (
        Required,
        NotRequired,
    ):
        annotation = annotation.__args__[0]  # (1)!
    if manager := _is_field_managed_value(name, annotation):  # (2)!
        if allow_managed:
            return manager
        else:
            raise ValueError(f"This {annotation} not allowed in this position")
    elif channel := _is_field_channel(annotation):  # (3)!
        channel.key = name
        return channel
    elif channel := _is_field_binop(annotation):  # (4)!
        channel.key = name
        return channel

    fallback: LastValue = LastValue(annotation)  # (5)!
    fallback.key = name
    return fallback
```

1. Strips `typing.Required` and `typing.NotRequired` wrappers before inspecting `Annotated` metadata in `libs/langgraph/langgraph/graph/state.py::_get_channel`.
2. `_is_field_managed_value()` matches a trailing `ManagedValue` subclass; `allow_managed=False` rejects managed specs on `ROOT` channels (while `_add_schema()` rejects them on distinct `input_schema` and `output_schema` types).
3. `_is_field_channel()` scans `__metadata__` for a `BaseChannel` instance or subclass, instantiating channel classes via `item(typ.__origin__ if hasattr(typ, "__origin__") else typ)`.
4. `_is_field_binop()` checks `__metadata__[-1]` for a callable taking two positional parameters and wraps it in `BinaryOperatorAggregate`, raising `ValueError` on arity mismatch.
5. Keys without managed, channel, or binary-reducer metadata fall back to `LastValue(annotation)`, enforcing at most one write per super-step.

| Declaration / Surface | Lowering Helper | Runtime Target | Barrier & Projection Semantics |
| :--- | :--- | :--- | :--- |
| `x: T` (unannotated key) | `_get_channel()` fallback | `LastValue(T)` | Stores latest value; raises `InvalidUpdateError` on concurrent writes in one step. |
| `Annotated[T, fn]` | `_is_field_binop()` | `BinaryOperatorAggregate(typ, fn)` | Folds step updates in deterministic task order via `fn(value, update)`; honors `Overwrite`. |
| `Annotated[T, BaseChannel]` | `_is_field_channel()` | `BaseChannel` instance | Binds explicit channel class or instance (such as `EphemeralValue` or `Topic`). |
| `IsLastStep` / `RemainingSteps` | `_is_field_managed_value()` | `ManagedValueSpec` (`self.managed`) | Computed per step from `PregelScratchpad` (`step`, `stop`); never persisted. |
| `MessagesState` / `add_messages` | `_get_indexed_reducer()` | `BinaryOperatorAggregate` + `_idx` | Upserts messages by `id` via `_add_messages_indexed` and `_IndexedMessageCache`. |
| Unannotated root type `T` | `_get_channels()` root path | `{ROOT: _get_channel(ROOT, T, ...)}` | Single-channel state (`ROOT`) read and written without dict key unpacking. |
| `BaseModel` / `dataclass` schema | `_pick_mapper()` / `get_update_as_tuples()` | `partial(_coerce_state, schema)` | Reconstructs typed instance on read; extracts declared attributes to `(key, value)` tuples (omitting unset `None`-default fields on `BaseModel`). |
| `input_schema` / `output_schema` | `_add_schema(..., allow_managed=False)` | Filtered channel key subset | Restricts `START` ingress or graph output projection; forbids `ManagedValue` fields. |

## Under the Hood

??? info "Under the hood: Multi-schema channel sharing and Pydantic update filtering"
    `StateGraph._add_schema()` (`libs/langgraph/langgraph/graph/state.py`) caches
    inspected types in `self.schemas` and merges discovered channels into `self.channels`.
    When `input_schema`, `output_schema`, or a per-node `input_schema` redeclares an
    existing key without reducer metadata, `_add_schema()` allows its `LastValue` fallback
    to share the registered channel, whereas conflicting non-`LastValue` channels raise
    `ValueError` (`BinaryOperatorAggregate.__eq__` checks operator identity, treating
    `<lambda>` callables as equal).

    On node exit, `CompiledStateGraph.attach_node()` inspects non-dict return values via
    `get_cached_annotated_keys(type(input))` (`libs/langgraph/langgraph/_internal/_fields.py`,
    backed by a `WeakKeyDictionary` MRO cache) and calls `get_update_as_tuples()`. For
    Pydantic `BaseModel` instances, `get_update_as_tuples()` omits `None`-valued fields
    unless the declared field default is non-`None` or the key appears in
    `input.model_fields_set`, preventing unset optional attributes from overwriting active
    channel state.

??? info "Under the hood: Dynamic ManagedValue evaluation from PregelScratchpad"
    `IsLastStep` and `RemainingSteps` (`libs/langgraph/langgraph/managed/is_last_step.py`)
    alias `Annotated` types backed by `IsLastStepManager` and `RemainingStepsManager`, both
    subclasses of `ManagedValue` (`libs/langgraph/langgraph/managed/base.py`). At run start,
    `libs/langgraph/langgraph/pregel/_checkpoint.py::channels_from_checkpoint` separates
    `ManagedValueSpec` classes from `BaseChannel` instances so managed keys are excluded
    from checkpoints and version maps, while
    `libs/langgraph/langgraph/pregel/_algo.py::_proc_input` and `local_read` compute their
    values dynamically per task:

    ```python
    class IsLastStepManager(ManagedValue[bool]):
        @staticmethod
        def get(scratchpad: PregelScratchpad) -> bool:
            return scratchpad.step == scratchpad.stop - 1  # (1)!

    IsLastStep = Annotated[bool, IsLastStepManager]

    class RemainingStepsManager(ManagedValue[int]):
        @staticmethod
        def get(scratchpad: PregelScratchpad) -> int:
            return scratchpad.stop - scratchpad.step

    RemainingSteps = Annotated[int, RemainingStepsManager]
    ```

    1. Evaluates recursion budget bounds directly from the task's `PregelScratchpad` (`step` and `stop`) on every super-step without mutating channel state.

??? info "Under the hood: ID-keyed message merging and _IndexedMessageCache"
    `MessagesState` (`libs/langgraph/langgraph/graph/message.py`) defines
    `messages: Annotated[list[AnyMessage], add_messages]`, where `add_messages` coerces
    message-like inputs, assigns UUIDv4 IDs when `m.id is None`, replaces existing messages
    matching `m.id` in place, deletes targeted entries on `RemoveMessage(id=...)`, and
    truncates prior history when `RemoveMessage(id=REMOVE_ALL_MESSAGES)`
    (`"__remove_all__"`) appears.

    To avoid rebuilding an `id -> index` map across the full history on every step,
    `add_messages` attaches `_add_messages_indexed`
    (`libs/langgraph/langgraph/graph/message.py`) via `_langgraph_indexed_reducer`. When
    `BinaryOperatorAggregate` (`libs/langgraph/langgraph/channels/binop.py`) detects that
    hook (for `format=None`), it allocates `_IndexedMessageCache` (`binop.py`) on
    `self._idx` and routes `update()` through `_update_indexed()`, maintaining
    `tracked_list`, `snapshot`, `index`, and `obj_ids` with copy-on-write `fork()` across
    `channel.copy()`:

    ```python
    class BinaryOperatorAggregate(Generic[Value], BaseChannel[Value, Value, Value]):
        __slots__ = ("value", "operator", "_indexed_reducer", "_idx")

        def __init__(self, typ: type[Value], operator: Callable[[Value, Value], Value]):
            super().__init__(typ)
            self.operator = operator
            self._indexed_reducer: Any = _get_indexed_reducer(operator)  # (1)!
            self._idx: _IndexedMessageCache | None = (
                _IndexedMessageCache() if self._indexed_reducer is not None else None
            )
            # ...
    ```

    1. Binds `_add_messages_indexed` (`libs/langgraph/langgraph/graph/message.py`) to an `_IndexedMessageCache` instance (`libs/langgraph/langgraph/channels/binop.py`) so `_update_indexed()` passes cached `(merged, index, obj_ids)` tuples across updates.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [State Schemas and Reducers — Internals](internals.md) for the symbol-to-file
    source map, channel-initialization and `_IndexedMessageCache` invariants, and the
    step-by-step schema lowering and message reduction call trace.
