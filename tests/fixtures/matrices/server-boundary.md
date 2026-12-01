# Server boundary

How does the built-in request boundary classify status codes, response bodies, error reporting, and `RequestLine` attachment across inner `buildRequest` failures and outer handler/setup faults?

## Reading

Each row matches when every condition cell matches the request-boundary subject. Blank condition cells match any value on that axis. Every matching active row contributes its outcome columns. Row state `holds` means the current implementation enforces the rule today.

## Axes

| column       | part      | from                                                      |
| ------------ | --------- | --------------------------------------------------------- |
| phase        | condition | Boundary stage (`inner` before `Request`, `outer` after)  |
| fault        | condition | Thrown or returned fault class                            |
| expose       | condition | `ServerOptions.expose` flag                               |
| disconnected | condition | Whether the server observed peer disconnect before fault  |
| status       | outcome   | Rendered HTTP status class                                |
| body         | outcome   | Rendered response body class                              |
| reported     | outcome   | Whether `error` event and `report` sink fire              |
| requestline  | outcome   | Whether `RequestLine` is carried when a fault is reported |

## Rules

| id                 | phase | fault               | expose | disconnected | status  | body            | reported | requestline | why                                                                                                                      | state | today |
| ------------------ | ----- | ------------------- | ------ | ------------ | ------- | --------------- | -------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ | ----- | ----- |
| server-boundary-1  | inner |                     |        |              | 400     | invalid-request | no       | na          | Inner phase failure before Request construction renders silent 400 with no RequestLine.                                  | holds |       |
| server-boundary-2  | outer | httperror-null-body |        |              | carried | empty           | no       | na          | Outer phase HTTPError with null-body status carries status, empty body, and stays silent.                                | holds |       |
| server-boundary-3  | outer | httperror-admitted  |        |              | carried | error-message   | no       | na          | Outer phase HTTPError with admitted body status carries status and message silently.                                     | holds |       |
| server-boundary-4  | outer | httperror-invalid   | true   | false        | 500     | error-message   | yes      | present     | Outer phase invalid-status HTTPError with expose on and connected peer renders 500 message and reports with RequestLine. | holds |       |
| server-boundary-5  | outer | httperror-invalid   | false  | false        | 500     | hidden          | yes      | present     | Outer phase invalid-status HTTPError with expose off and connected peer hides 500 body and reports with RequestLine.     | holds |       |
| server-boundary-6  | outer | httperror-invalid   | true   | true         | 500     | error-message   | no       | na          | Outer phase invalid-status HTTPError with expose on after peer disconnected renders 500 message without reporting.       | holds |       |
| server-boundary-7  | outer | httperror-invalid   | false  | true         | 500     | hidden          | no       | na          | Outer phase invalid-status HTTPError with expose off after peer disconnected hides 500 body without reporting.           | holds |       |
| server-boundary-8  | outer | error               | true   | false        | 500     | error-message   | yes      | present     | Outer phase Error with expose on and connected peer exposes message and reports with RequestLine.                        | holds |       |
| server-boundary-9  | outer | error               | false  | false        | 500     | hidden          | yes      | present     | Outer phase Error with expose off and connected peer hides message and reports with RequestLine.                         | holds |       |
| server-boundary-10 | outer | error               | true   | true         | 500     | error-message   | no       | na          | Outer phase Error with expose on after peer disconnected exposes message without reporting.                              | holds |       |
| server-boundary-11 | outer | error               | false  | true         | 500     | hidden          | no       | na          | Outer phase Error with expose off after peer disconnected hides message without reporting.                               | holds |       |
| server-boundary-12 | outer | primitive           |        | false        | 500     | hidden          | yes      | present     | Outer phase primitive throw with connected peer always hides body and reports with RequestLine.                          | holds |       |
| server-boundary-13 | outer | primitive           |        | true         | 500     | hidden          | no       | na          | Outer phase primitive throw after peer disconnected hides body without reporting.                                        | holds |       |
