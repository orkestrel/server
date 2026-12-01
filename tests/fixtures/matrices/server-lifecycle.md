# Server lifecycle

How does a `Server` transition across `ServerStatus` values when `start`, listen completion or failure, `stop`, drain completion, and `destroy` occur?

## Reading

Each row matches when every condition column matches the candidate state and lifecycle event. Every active row contributes its target state `to` and lifecycle `outcome`. Row state `holds` means the current implementation enforces the rule today.

## Axes

| column  | part      | from                                  |
| ------- | --------- | ------------------------------------- |
| from    | condition | `ServerStatus` before the event       |
| event   | condition | Lifecycle call or internal completion |
| to      | outcome   | `ServerStatus` after the event        |
| outcome | outcome   | Synchronous or settled call behavior  |

## Transitions

| id                  | from      | event       | to        | outcome        | why                                                                        | state | today |
| ------------------- | --------- | ----------- | --------- | -------------- | -------------------------------------------------------------------------- | ----- | ----- |
| server-lifecycle-1  | idle      | start       | starting  | accepts        | Starting from idle enters starting and begins binding.                     | holds |       |
| server-lifecycle-2  | idle      | listen_ok   | idle      | ignored        | Listen completion has no effect while idle.                                | holds |       |
| server-lifecycle-3  | idle      | listen_fail | idle      | ignored        | Listen failure has no effect while idle.                                   | holds |       |
| server-lifecycle-4  | idle      | stop        | idle      | noop           | Stopping before start resolves at once while idle.                         | holds |       |
| server-lifecycle-5  | idle      | drain_done  | idle      | ignored        | Drain completion has no effect while idle.                                 | holds |       |
| server-lifecycle-6  | idle      | destroy     | stopped   | tears_down     | Destroying from idle tears down to stopped.                                | holds |       |
| server-lifecycle-7  | starting  | start       | starting  | rejects_status | Starting while already starting rejects with STATUS.                       | holds |       |
| server-lifecycle-8  | starting  | listen_ok   | listening | binds          | Resolving bind moves starting to listening.                                | holds |       |
| server-lifecycle-9  | starting  | listen_fail | idle      | resets         | A failed, aborted, or timed-out bind resets starting to idle.              | holds |       |
| server-lifecycle-10 | starting  | stop        | starting  | noop           | Stopping while binding resolves immediately and leaves starting to settle. | holds |       |
| server-lifecycle-11 | starting  | drain_done  | starting  | ignored        | Drain completion has no effect while starting.                             | holds |       |
| server-lifecycle-12 | starting  | destroy     | stopped   | tears_down     | Destroying while starting tears down to stopped.                           | holds |       |
| server-lifecycle-13 | listening | start       | listening | rejects_status | Starting while listening rejects with STATUS.                              | holds |       |
| server-lifecycle-14 | listening | listen_ok   | listening | ignored        | Listen completion has no effect while already listening.                   | holds |       |
| server-lifecycle-15 | listening | listen_fail | listening | ignored        | Listen failure has no effect while already listening.                      | holds |       |
| server-lifecycle-16 | listening | stop        | stopping  | drains         | Stopping while listening moves to stopping and drains work.                | holds |       |
| server-lifecycle-17 | listening | drain_done  | listening | ignored        | Drain completion has no effect before stopping begins.                     | holds |       |
| server-lifecycle-18 | listening | destroy     | stopped   | tears_down     | Destroying while listening force-closes to stopped.                        | holds |       |
| server-lifecycle-19 | stopping  | start       | stopping  | rejects_status | Starting while stopping rejects with STATUS.                               | holds |       |
| server-lifecycle-20 | stopping  | listen_ok   | stopping  | ignored        | Listen completion has no effect while stopping.                            | holds |       |
| server-lifecycle-21 | stopping  | listen_fail | stopping  | ignored        | Listen failure has no effect while stopping.                               | holds |       |
| server-lifecycle-22 | stopping  | stop        | stopping  | joins_stop     | Calling stop again while stopping joins the active stop promise.           | holds |       |
| server-lifecycle-23 | stopping  | drain_done  | stopped   | closes         | Completing drain and close moves stopping to stopped.                      | holds |       |
| server-lifecycle-24 | stopping  | destroy     | stopped   | tears_down     | Destroying while stopping force-closes to stopped.                         | holds |       |
| server-lifecycle-25 | stopped   | start       | starting  | accepts        | Restarting from stopped enters starting cleanly.                           | holds |       |
| server-lifecycle-26 | stopped   | listen_ok   | stopped   | ignored        | Listen completion has no effect while stopped.                             | holds |       |
| server-lifecycle-27 | stopped   | listen_fail | stopped   | ignored        | Listen failure has no effect while stopped.                                | holds |       |
| server-lifecycle-28 | stopped   | stop        | stopped   | noop           | Stopping while already stopped resolves immediately.                       | holds |       |
| server-lifecycle-29 | stopped   | drain_done  | stopped   | ignored        | Drain completion has no effect while stopped.                              | holds |       |
| server-lifecycle-30 | stopped   | destroy     | stopped   | noop           | Destroying while stopped is an idempotent no-op.                           | holds |       |
