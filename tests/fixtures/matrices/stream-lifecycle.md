# Stream lifecycle

How does an SSE `Stream` transition across open-ready, open-pressured, and closed states under `write`, `pull`, `comment`, `drain`, `end`, and `cancel`?

## Reading

Each row matches when `from`, `event`, and any non-blank guard column match the candidate state, event, and queue capacity guard. Every active row contributes its target state `to` and behavioral `outcome`. Row state `holds` means the current implementation enforces the rule today.

## Axes

| column   | part      | from                                                  |
| -------- | --------- | ----------------------------------------------------- |
| from     | condition | Stream state before the operation                     |
| event    | condition | Producer method or consumer `ReadableStream` signal   |
| has_room | condition | Whether controller `desiredSize > 0` after the action |
| to       | outcome   | Stream state after the operation                      |
| outcome  | outcome   | Readiness, wakeup, or close outcome                   |

## Transitions

| id                  | from           | event   | has_room | to             | outcome         | why                                                                                         | state | today |
| ------------------- | -------------- | ------- | -------- | -------------- | --------------- | ------------------------------------------------------------------------------------------- | ----- | ----- |
| stream-lifecycle-1  | open_ready     | write   | true     | open_ready     | enqueued_ready  | Writing while queue retains positive capacity stays open_ready and returns true.            | holds |       |
| stream-lifecycle-2  | open_ready     | write   | false    | open_pressured | enqueued_full   | Writing to the high-water mark moves open_ready to open_pressured and returns false.        | holds |       |
| stream-lifecycle-3  | open_ready     | pull    |          | open_ready     | noop            | Pulling while open_ready stays open_ready.                                                  | holds |       |
| stream-lifecycle-4  | open_ready     | comment | true     | open_ready     | enqueued        | Commenting while queue retains positive capacity stays open_ready.                          | holds |       |
| stream-lifecycle-5  | open_ready     | comment | false    | open_pressured | enqueued        | Commenting to the high-water mark moves open_ready to open_pressured.                       | holds |       |
| stream-lifecycle-6  | open_ready     | drain   |          | open_ready     | resolves        | Calling drain while open_ready resolves immediately.                                        | holds |       |
| stream-lifecycle-7  | open_ready     | end     |          | closed         | closes          | Ending an open_ready stream closes the controller and enters closed.                        | holds |       |
| stream-lifecycle-8  | open_ready     | cancel  |          | closed         | cancels         | Consumer cancellation from open_ready marks the stream closed.                              | holds |       |
| stream-lifecycle-9  | open_pressured | write   |          | open_pressured | enqueued_full   | Writing while open_pressured stays open_pressured and returns false.                        | holds |       |
| stream-lifecycle-10 | open_pressured | pull    | true     | open_ready     | wakes_drained   | Pulling that restores positive capacity moves open_pressured to open_ready and wakes drain. | holds |       |
| stream-lifecycle-11 | open_pressured | pull    | false    | open_pressured | stays_parked    | Pulling that leaves non-positive capacity keeps open_pressured and keeps drain parked.      | holds |       |
| stream-lifecycle-12 | open_pressured | comment |          | open_pressured | enqueued        | Commenting while open_pressured stays open_pressured.                                       | holds |       |
| stream-lifecycle-13 | open_pressured | drain   |          | open_pressured | parks           | Calling drain while open_pressured parks until pull or closure.                             | holds |       |
| stream-lifecycle-14 | open_pressured | end     |          | closed         | wakes_closed    | Ending an open_pressured stream settles any parked drain and enters closed.                 | holds |       |
| stream-lifecycle-15 | open_pressured | cancel  |          | closed         | wakes_cancelled | Consumer cancellation from open_pressured settles any parked drain and enters closed.       | holds |       |
| stream-lifecycle-16 | closed         | write   |          | closed         | noop_false      | Writing after closed is a safe no-op returning false.                                       | holds |       |
| stream-lifecycle-17 | closed         | pull    |          | closed         | noop            | Pulling after closed is a safe no-op.                                                       | holds |       |
| stream-lifecycle-18 | closed         | comment |          | closed         | noop            | Commenting after closed is a safe no-op.                                                    | holds |       |
| stream-lifecycle-19 | closed         | drain   |          | closed         | resolves        | Draining a closed stream resolves immediately.                                              | holds |       |
| stream-lifecycle-20 | closed         | end     |          | closed         | noop            | Ending an already closed stream is idempotent.                                              | holds |       |
| stream-lifecycle-21 | closed         | cancel  |          | closed         | noop            | Cancelling an already closed stream is idempotent.                                          | holds |       |
