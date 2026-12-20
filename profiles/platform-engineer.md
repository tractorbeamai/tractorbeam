# Backend or platform engineer

**Decision:** Can my team deploy this inside our infrastructure and recover it safely when something fails?

They own the services, queues and on-call rotation. They may already use a workflow engine. They need to know which responsibilities Tractorbeam takes on and which ones still belong to the application or its operators.

## What they need to know

A worker sends a write to an external service. The service accepts it, then the connection drops before the worker receives a reply. Repeating the write could charge a customer twice. Dropping it could leave the customer's account out of date.

- Where does customer code run? Can a worker connect outbound, and who authenticates it?
- Which records survive a restart? Which parts of a handler can run again?
- Does a timeout stop the external operation or just stop waiting for its result?
- Which ID can the destination use to recognize a retry? What happens when retries run out?

## What would convince them

Follow one failure from the lost reply through recovery. Identify who retries, what stays recorded and what the operator can inspect. Separate replaying a handler, resending a completion report and redelivering an outbox write. State where recovery requires intervention or lacks a supported path.

Use the [function replay timeline](../docs/functions.md#one-document-four-invocations), [worker limits](../docs/reference/worker.md#current-limits) and [failed deliveries](../docs/reference/outbox.md#failed-deliveries) to answer those questions for each deployment.
