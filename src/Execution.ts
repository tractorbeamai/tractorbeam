import * as Context from "effect/Context";

// Like WorkflowInstance, this belongs to a run, never to the worker's registration.
// The backend owns the claim. A retry keeps the execution ID and gets a new attempt.
export class Execution extends Context.Service<
  Execution,
  {
    readonly executionId: string;
    readonly attempt: number;
  }
>()("tractorbeam-effect-draft/Execution") {}
