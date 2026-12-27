# Flows

A flow is a trigger and a list of steps, written at `/api/flows` or in Studio. Its steps run in order, as the role in `run_as_role`.

## Triggers

| `trigger.type` | Runs | Also needs |
|---|---|---|
| `manual` | On `POST /api/flows/:id/run`; the request's JSON body is the trigger data | |
| `on_create`, `on_update`, `on_delete` | After a write to the collection commits | `collection` |
| `cron` | On a schedule | `cron`, a 5-field expression, read in the server's time zone |

A schedule is checked once a minute. An occurrence runs at most once: a flow the engine was stopped in the middle of is not started again, and its next occurrence runs as usual. One that falls due while the flow is still running waits for it to end. A flow that fell due while the engine was off runs once when it starts; one that was switched off waits for its next occurrence.

## Steps

| `type` | Does |
|---|---|
| `condition` | Evaluates a CEL `expression`. False ends the run, or skips the steps named in the losing branch. A condition that is itself skipped skips the steps of both its branches |
| `send_email` | Sends a mail through the configured mail server. `from` (`shop@example.com` or `Shop <shop@example.com>`) replaces the configured sender, where the server allows it |
| `webhook` | Calls a public URL |
| `send_notification` | Notifies a user, or everyone who holds a role |
| `export_collection` | Writes a collection's rows to CSV, and mails the file if `email_to` is set |
| `create_record` | Creates a record: `collection`, `data` |
| `update_record` | Changes the fields in `data` of the record `id` in `collection` |
| `delete_record` | Deletes the record `id` in `collection` |
| `run_action` | Runs an extension's action: `extension`, `action`, `input` |
| `run_script` | Runs a script in the sandbox. Only an instance administrator may write one |

A step that fails stops the run, unless its `on_error` is `continue`. A `webhook` step fails when the receiver answers with anything but a 2xx status. The run is then marked failed and kept in the dead-letter list (`GET /api/flows/dlq`) with the data that started it. Studio lists these on the flows page, where *Run again* starts the flow from its first step with the same data (`POST /api/flows/dlq/:id/retry`). A run the engine was stopped in the middle of is listed there too, within about three minutes, as `interrupted`. It is never started again by itself. Its first steps may have run already.

*Run again* writes again too: a record the first steps created is created a second time.

The flow's page in Studio lists its last 50 runs. Opening one shows the data that started it, what the last step answered, and the lines its scripts wrote (`GET /api/flows/runs/:runId`).

A trigger that cannot start its run, because the database refuses connections for instance, is tried again for 8 to 17 minutes. When the last try fails too, a failed run says so and names the record; it is not in the dead-letter list, since the flow never read the record's data.

A condition with no branches ends the run when it is false. With branches, the run goes on either way: `true_branch` and `false_branch` list the ids of later steps, the steps of the branch that lost are skipped, and a step in neither always runs. Studio's flow editor sets the branches step by step.

## Steps that write

A `create_record`, `update_record` or `delete_record` step does what `POST /api/data/:collection`, `PATCH` and `DELETE /api/data/:collection/:id` do, as the flow's role: the role's grants, the row and column rules, the validation rules and the events are the same. The step fails with the API's message where the API would refuse, and its output is the API's answer. The role is not a person: `created_by` stays empty, and a row rule on the current user matches no record.

```json
{
  "type": "create_record",
  "config": {
    "collection": "tasks",
    "data": { "title": "Call {{trigger.record.name}}", "request": "{{trigger.record.id}}" }
  }
}
```

A `run_action` step does what `POST /ext/:extension/actions/:action` does, as the flow's role, which needs the action's permission. An action that needs the `admin` permission is refused, because it asks for a person's recent sign-in.

Each step is a transaction of its own. A step that fails leaves nothing behind, and what the steps before it wrote stays. Changes that must happen together belong in one action.

A flow is never started by its own writes, directly or through other flows, and neither is it by those of a job its action queued. At most five flows can start one another; the next one is recorded as a failed run. This does not reach over HTTP: a flow that calls the instance's own API through a `webhook` step can still start itself.

## Values from the record

Two names carry a run's data:

- `trigger`: what started the run. For a data trigger, `trigger.collection`, `trigger.event` and `trigger.record`, the record as the flow's role reads it. For a manual run, the request body.
- `output`: what the step before returned.

A condition reads them in its expression: `trigger.record.total > 1000.0`.

The other steps read them as `{{path}}` in their text:

```json
{
  "type": "send_email",
  "config": {
    "to": "{{trigger.record.email}}",
    "subject": "Order {{trigger.record.number}}",
    "body": "Hello {{trigger.record.name}}"
  }
}
```

| Step | Fields that take `{{path}}` |
|---|---|
| `send_email` | `to`, `from`, `cc`, `bcc`, `subject`, `body`, `body_html` |
| `webhook` | `url`, `headers`, `body` |
| `send_notification` | `user_id`, `title`, `message`, `action_url` |
| `export_collection` | `filename`, `email_to`, `email_subject`, `email_body` |
| `create_record`, `update_record` | `data`, and `id` of the second |
| `delete_record` | `id` |
| `run_action` | `input` |
| `run_script` | `input` |

- A path is names and array positions joined by dots: `{{trigger.record.lines.0.sku}}`. It is not an expression.
- When a field of the collection is renamed, conditions, paths, the columns of an export and the fields a step writes take the new name. A script's code does not.
- A path that starts with another name is refused with `400` when the step is saved.
- A field that is `null` is an empty text. A path with no value fails the step, and nothing is sent.
- A value is escaped in a mail's HTML and percent-encoded inside a URL. A URL that is one token is used as it is.
- In a webhook's `body`, a record's `data` and the `input` of an action or a script, a text that is one token becomes the value itself: `{"total": "{{trigger.record.total}}"}` sends a number.
