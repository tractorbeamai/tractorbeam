export { make } from "./internal/resource.ts";
export {
  all,
  exclusive,
  fairShare,
  maxConcurrency,
  maxRequests,
  policy,
  prefixAffinity,
  tokenBucket,
  type Policy,
} from "./internal/resourcePolicy.ts";
