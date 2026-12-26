import { Resource } from "alchemy";
import type * as Redacted from "effect/Redacted";

export interface VercelFunctionProps {
  // A module that exports `{ fetch }`, relative to the directory you deploy from.
  readonly main: string;
  readonly env: Record<string, Redacted.Redacted<string>>;
}

// Alchemy has no Vercel provider, so this example declares the one resource it
// needs: a project that serves one function. VercelProvider.ts deploys it.
export type VercelFunction = Resource<
  "Vercel.Function",
  VercelFunctionProps,
  { readonly projectId: string; readonly url: string; readonly hash: string }
>;

export const VercelFunction = Resource<VercelFunction>("Vercel.Function");
